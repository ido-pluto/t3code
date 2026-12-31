import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import {
  DEFAULT_EMBEDDED_IDE_ADAPTER,
  EMBEDDED_IDE_BRIDGE_WS_PATH,
  EMBEDDED_IDE_PROXY_PREFIX,
  EMBEDDED_IDE_ROUTE_PREFIX,
  EmbeddedIdeAdapterId,
  EmbeddedIdeEnsureRequestSchema,
  IdeOpenFileRequestSchema,
} from "@t3tools/contracts/embeddedIde";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Cookies from "effect/http/Cookies";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "../os-jank.ts";
import { requestUrl } from "../requestUrl.ts";
import * as EmbeddedIdeService from "./EmbeddedIdeService.ts";
import * as IdeBridgeService from "./IdeBridgeService.ts";

const IDE_PROXY_AUTH_COOKIE_PREFIX = "t3_ide_proxy_auth";
const IDE_PROXY_AUTH_TTL_MS = 12 * 60 * 60 * 1000;

const ideProxyCookieName = (port: number): string => `${IDE_PROXY_AUTH_COOKIE_PREFIX}_${port}`;

const decodeEnsureRequest = Schema.decodeUnknownOption(EmbeddedIdeEnsureRequestSchema);
const decodeOpenFileRequest = Schema.decodeUnknownOption(IdeOpenFileRequestSchema);
const decodeAdapterId = Schema.decodeUnknownOption(EmbeddedIdeAdapterId);
const WebConfigJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeWebConfig = Schema.decodeUnknownOption(WebConfigJson);
const encodeWebConfig = Schema.encodeSync(WebConfigJson);

const WORKBENCH_CONFIG_META_PATTERN =
  /(<meta\s+id="vscode-workbench-web-configuration"\s+data-settings=")([^"]*)(")/iu;

const decodeHtmlAttr = (value: string): string =>
  value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

const encodeHtmlAttr = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/**
 * Injects the user's desktop appearance defaults (colorTheme, iconTheme, editor settings) and
 * disables Restricted Mode workspace-trust prompts directly into VS Code Web's workbench config
 * meta tag so embedded VS Code paints in the user's Dark+ theme on its very first frame.
 */
function injectWebWorkbenchConfig(
  html: string,
  defaults: Readonly<Record<string, unknown>>,
  externalAuthority?: string,
): string {
  return html.replace(
    WORKBENCH_CONFIG_META_PATTERN,
    (full, prefix: string, rawAttr: string, suffix: string) => {
      const parsed = decodeWebConfig(decodeHtmlAttr(rawAttr));
      if (Option.isNone(parsed)) return full;
      const existing = parsed.value;
      const existingDefaults =
        typeof existing.configurationDefaults === "object" &&
        existing.configurationDefaults !== null &&
        !Array.isArray(existing.configurationDefaults)
          ? (existing.configurationDefaults as Record<string, unknown>)
          : {};
      const mergedDefaults: Record<string, unknown> = {
        ...existingDefaults,
        ...defaults,
      };
      const colorTheme =
        typeof mergedDefaults["workbench.colorTheme"] === "string"
          ? mergedDefaults["workbench.colorTheme"]
          : "Dark+";
      const themeType = /light/iu.test(colorTheme) ? "light" : "dark";
      const existingFolderUri =
        typeof existing.folderUri === "object" &&
        existing.folderUri !== null &&
        !Array.isArray(existing.folderUri)
          ? (existing.folderUri as Record<string, unknown>)
          : null;
      const patchedFolderUri =
        externalAuthority && existingFolderUri && existingFolderUri.scheme === "vscode-remote"
          ? { ...existingFolderUri, authority: externalAuthority }
          : existingFolderUri;
      const nextConfig: Record<string, unknown> = {
        ...existing,
        ...(externalAuthority && typeof existing.remoteAuthority === "string"
          ? { remoteAuthority: externalAuthority }
          : {}),
        ...(patchedFolderUri ? { folderUri: patchedFolderUri } : {}),
        initialColorTheme: { themeType },
        configurationDefaults: mergedDefaults,
      };
      return `${prefix}${encodeHtmlAttr(encodeWebConfig(nextConfig))}${suffix}`;
    },
  );
}

type IdeSessionId = Parameters<SessionStore.SessionStore["Service"]["awaitInvalidation"]>[0];

interface ProxyGrant {
  readonly sessionId: IdeSessionId;
  readonly expiresAtMs: number;
}

const activeProxyGrants = new Map<string, ProxyGrant>();

const mintProxyGrant = Effect.fn("EmbeddedIdeRoutes.mintProxyGrant")(function* (
  sessionId: IdeSessionId,
) {
  const now = yield* Clock.currentTimeMillis;
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const secret = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  for (const [key, grant] of activeProxyGrants) {
    if (grant.expiresAtMs <= now) activeProxyGrants.delete(key);
  }
  activeProxyGrants.set(secret, {
    sessionId,
    expiresAtMs: now + IDE_PROXY_AUTH_TTL_MS,
  });
  return secret;
});

const parseCookieHeader = (cookieHeader: string | undefined): Map<string, string> => {
  const result = new Map<string, string>();
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name.length > 0) result.set(name, value);
  }
  return result;
};

const stripIdeProxyCookie = (
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined => {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith(`${cookieName}=`));
  return kept.length > 0 ? kept.join("; ") : undefined;
};

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "x-forwarded-proto",
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "transfer-encoding",
  "connection",
  "x-frame-options",
  "set-cookie",
]);

/** Emits separate `Set-Cookie` headers while preserving raw upstream `valueEncoded` and stripping `domain`. */
export function buildProxyResponseCookies(input: {
  readonly upstreamCookies: Cookies.Cookies;
  readonly authCookie: { readonly name: string; readonly value: string } | null;
  readonly supportsSecurePartitioned: boolean;
}): Cookies.Cookies {
  let cookies = Cookies.empty;
  for (const cookie of Object.values(input.upstreamCookies.cookies)) {
    const baseOptions = { ...cookie.options };
    delete baseOptions.domain;
    const nextOptions: Cookies.Cookie["options"] = input.supportsSecurePartitioned
      ? {
          ...baseOptions,
          sameSite: "none",
          secure: true,
          partitioned: true,
        }
      : {
          ...baseOptions,
          secure: false,
          partitioned: false,
          ...(baseOptions.sameSite === "none" ? { sameSite: "lax" as const } : {}),
        };
    // Preserve `cookie.valueEncoded` directly via `Cookies.setCookie` so raw `/` paths in
    // `vscode-secret-key-path` are never percent-encoded to `%2F`.
    cookies = Cookies.setCookie(cookies, { ...cookie, options: nextOptions });
  }
  if (input.authCookie !== null) {
    cookies = Cookies.setUnsafe(
      cookies,
      input.authCookie.name,
      input.authCookie.value,
      input.supportsSecurePartitioned
        ? {
            path: EMBEDDED_IDE_PROXY_PREFIX,
            httpOnly: true,
            sameSite: "none",
            secure: true,
            partitioned: true,
          }
        : {
            path: EMBEDDED_IDE_PROXY_PREFIX,
            httpOnly: true,
            sameSite: "lax",
          },
    );
  }
  return cookies;
}

const ALLOWED_FRAME_ANCESTORS =
  "'self' t3code: t3code-dev: app: http://127.0.0.1:* http://localhost:*";

const relaxFrameAncestors = (csp: string): string => {
  if (/frame-ancestors\s+[^;]+/iu.test(csp)) {
    return csp.replace(/frame-ancestors\s+[^;]+/iu, `frame-ancestors ${ALLOWED_FRAME_ANCESTORS}`);
  }
  return `${csp}; frame-ancestors ${ALLOWED_FRAME_ANCESTORS}`;
};

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const upstreamWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

const pumpFrames = Effect.fnUntraced(function* (source: Socket.Socket, sink: Socket.Writer) {
  const { pull } = yield* source.reader;
  while (true) {
    yield* sink.writeAll(yield* pull);
  }
});

const proxyWebSocket = Effect.fn("EmbeddedIdeRoutes.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  origin: string,
  cookieName: string,
) {
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const client = yield* request.upgrade;
  const forwardedCookie = stripIdeProxyCookie(request.headers.cookie, cookieName);
  const wsHeaders: Record<string, string> = { origin };
  if (forwardedCookie) wsHeaders.cookie = forwardedCookie;
  const rawProtocol = request.headers["sec-websocket-protocol"];
  const protocols = rawProtocol
    ? rawProtocol
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
    : [];
  const upstream = yield* Socket.makeWebSocket(upstreamUrl, {
    openTimeout: "10 seconds",
    ...(protocols.length > 0 ? { protocols } : {}),
    headers: wsHeaders,
  }).pipe(Effect.provide(upstreamWebSocketConstructor));

  yield* Effect.scoped(
    Effect.gen(function* () {
      const writeToClient = yield* client.writer;
      const writeToUpstream = yield* upstream.writer;
      return yield* Effect.raceFirst(
        pumpFrames(upstream, writeToClient),
        pumpFrames(client, writeToUpstream),
      );
    }),
  ).pipe(
    Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
    Effect.ignoreCause,
  );
  return HttpServerResponse.empty();
});

const isAllowedBridgeAddress = (
  address: string | undefined,
  configuredHost: string | undefined,
): boolean => {
  if (address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1") {
    return true;
  }
  if (!address || !configuredHost) return false;
  const normalizedAddr = address.startsWith("::ffff:") ? address.slice(7) : address;
  const normalizedHost = configuredHost.replace(/^\[|\]$/gu, "");
  return normalizedAddr === normalizedHost;
};

const resolveExternalAuthority = (
  request: HttpServerRequest.HttpServerRequest,
): string | undefined =>
  request.headers["x-forwarded-host"]?.split(",")[0]?.trim() || request.headers.host;

const resolveExternalOrigin = (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
): string | null => {
  const authority = resolveExternalAuthority(request);
  if (!authority) return null;
  const proto = isSecureProxyRequest(request, url) ? "https" : "http";
  return `${proto}://${authority}`.toLowerCase();
};

export const isOriginAllowedForProxy = (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
): boolean => {
  const rawOrigin = request.headers.origin;
  if (!rawOrigin) return false;
  const authority = resolveExternalAuthority(request);
  if (!authority) return false;
  const normalizedOrigin = rawOrigin.trim().toLowerCase();
  const expected = resolveExternalOrigin(request, url);
  if (expected !== null && normalizedOrigin === expected) return true;
  // Behind TLS-terminating relays or reverse proxies that omit `x-forwarded-proto`, the browser
  // sends `Origin: https://<authority>` while the internal hop arrives over plain HTTP.
  return normalizedOrigin === `https://${authority}`.toLowerCase();
};

const timingSafeTokenEquals = (provided: string, expected: string): boolean => {
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
};

const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
};

export const isSecureProxyRequest = (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
): boolean => {
  const forwardedProto = request.headers["x-forwarded-proto"]?.split(",")[0]?.trim().toLowerCase();
  if (forwardedProto === "https") return true;
  if (url.protocol === "https:") return true;
  const authority = resolveExternalAuthority(request);
  if (
    authority &&
    request.headers.origin?.trim().toLowerCase() === `https://${authority}`.toLowerCase()
  ) {
    return true;
  }
  if (forwardedProto === "http") return false;
  try {
    const socket = NodeHttpServerRequest.toIncomingMessage(request).socket as
      | { encrypted?: boolean }
      | undefined;
    return socket?.encrypted === true;
  } catch {
    return false;
  }
};

const authenticateProxyRequest = Effect.fn("EmbeddedIdeRoutes.authenticateProxyRequest")(function* (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  cookieName: string,
) {
  const now = yield* Clock.currentTimeMillis;
  // Use `SameSite=None; Secure; Partitioned` on HTTPS or when a cross-site frame (e.g. Electron
  // `t3code://app`) embeds plain-HTTP loopback; keep `SameSite=Lax` (no `Secure`) for same-origin
  // `http://localhost` tabs so Safari/WebKit accepts the cookies cleanly.
  const isCrossSiteFrame = request.headers["sec-fetch-site"]?.trim().toLowerCase() === "cross-site";
  const supportsSecurePartitioned =
    isSecureProxyRequest(request, url) || (isLoopbackHostname(url.hostname) && isCrossSiteFrame);
  const cookies = parseCookieHeader(request.headers.cookie);
  const grantToken = cookies.get(cookieName);
  const existingGrant = grantToken ? activeProxyGrants.get(grantToken) : undefined;
  if (existingGrant && existingGrant.expiresAtMs > now) {
    return {
      sessionId: existingGrant.sessionId,
      grantToken: grantToken ?? null,
      authCookie: null as { readonly name: string; readonly value: string } | null,
      supportsSecurePartitioned,
    };
  }
  if (grantToken && existingGrant) {
    activeProxyGrants.delete(grantToken);
  }
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  yield* authenticateMediaRequest(AuthFilesystemWriteScope);
  const secret = yield* mintProxyGrant(session.sessionId);
  return {
    sessionId: session.sessionId,
    grantToken: secret,
    authCookie: { name: cookieName, value: secret },
    supportsSecurePartitioned,
  };
});

const statusHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthOrchestrationReadScope);
  const service = yield* EmbeddedIdeService.EmbeddedIdeService;
  const adapters = yield* service.status();
  return yield* HttpServerResponse.json({ adapters });
});

const ensureHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthTerminalOperateScope);
  yield* authenticateMediaRequest(AuthFilesystemWriteScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
  const decoded = decodeEnsureRequest(rawBody);
  const input = Option.isSome(decoded) ? decoded.value : {};
  const service = yield* EmbeddedIdeService.EmbeddedIdeService;
  return yield* service.ensureRunning(input).pipe(
    Effect.flatMap((result) => HttpServerResponse.json(result)),
    Effect.catchTags({
      EmbeddedIdeError: (error) =>
        HttpServerResponse.json({ error: error.message }, { status: 503 }),
    }),
  );
});

const parseAdapterFromProxyPath = (pathname: string): EmbeddedIdeAdapterId | null => {
  const rest = pathname.slice(EMBEDDED_IDE_PROXY_PREFIX.length);
  const firstSegment = rest.split("/").find((seg) => seg.length > 0);
  if (!firstSegment) return DEFAULT_EMBEDDED_IDE_ADAPTER;
  const parsed = decodeAdapterId(firstSegment);
  return Option.isSome(parsed) ? parsed.value : null;
};

const proxyHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const adapterId = parseAdapterFromProxyPath(url.value.pathname);
  if (adapterId === null) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const serverConfig = yield* ServerConfig.ServerConfig;
  const cookieName = ideProxyCookieName(serverConfig.port);
  const auth = yield* authenticateProxyRequest(request, url.value, cookieName);
  const sessions = yield* SessionStore.SessionStore;
  const invalidated = sessions.awaitInvalidation(auth.sessionId).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        for (const [key, grant] of activeProxyGrants) {
          if (grant.sessionId === auth.sessionId) {
            activeProxyGrants.delete(key);
          }
        }
      }),
    ),
    Effect.catchTags({
      SessionCredentialVerificationError: (error) =>
        failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
    }),
  );

  const service = yield* EmbeddedIdeService.EmbeddedIdeService;
  const running = yield* service.getRunning(adapterId);
  if (running === null) {
    return HttpServerResponse.text("Embedded IDE server is not running", { status: 503 });
  }

  const upstreamSearch = new URLSearchParams(url.value.search);
  upstreamSearch.delete("wsTicket");
  const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
  const upstreamUrl = `${running.origin}${url.value.pathname}${search}`;

  if (isWebSocketUpgrade(request)) {
    if (!isOriginAllowedForProxy(request, url.value)) {
      return HttpServerResponse.text("Forbidden Origin", { status: 403 });
    }
    return yield* Effect.raceFirst(
      proxyWebSocket(request, upstreamUrl.replace(/^http/u, "ws"), running.origin, cookieName),
      invalidated.pipe(Effect.as(HttpServerResponse.empty())),
    );
  }

  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  if (method !== "GET" && method !== "HEAD" && !isOriginAllowedForProxy(request, url.value)) {
    return HttpServerResponse.text("Forbidden Origin", { status: 403 });
  }

  const forwardHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (DROPPED_REQUEST_HEADERS.has(name) || value === undefined) continue;
    if (name === "cookie") {
      const stripped = stripIdeProxyCookie(value, cookieName);
      if (stripped) forwardHeaders.cookie = stripped;
      continue;
    }
    forwardHeaders[name] = value;
  }
  if (request.headers.origin !== undefined) {
    forwardHeaders.origin = running.origin;
  }

  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const upstreamReq = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders(forwardHeaders),
    method === "GET" || method === "HEAD"
      ? (self) => self
      : HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        }),
  );

  const upstreamRes = yield* httpClient.execute(upstreamReq);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(upstreamRes.headers)) {
    if (DROPPED_RESPONSE_HEADERS.has(name) || value === undefined) continue;
    if (name === "content-security-policy") {
      headers[name] = relaxFrameAncestors(value);
      continue;
    }
    headers[name] = value;
  }
  const responseCookies = buildProxyResponseCookies({
    upstreamCookies: upstreamRes.cookies,
    authCookie: auth.authCookie,
    supportsSecurePartitioned: auth.supportsSecurePartitioned,
  });

  const contentType = headers["content-type"];
  if (upstreamRes.status === 200 && contentType?.toLowerCase().includes("text/html")) {
    const html = yield* upstreamRes.text;
    const webDefaults = yield* service.getWebConfigurationDefaults();
    const externalAuthority = resolveExternalAuthority(request);
    const patchedHtml = injectWebWorkbenchConfig(html, webDefaults, externalAuthority);
    delete headers["content-length"];
    if (!headers["content-security-policy"]) {
      headers["content-security-policy"] = `frame-ancestors ${ALLOWED_FRAME_ANCESTORS}`;
    }
    return HttpServerResponse.text(patchedHtml, {
      status: upstreamRes.status,
      headers,
      contentType,
    }).pipe(HttpServerResponse.mergeCookies(responseCookies));
  }
  return HttpServerResponse.stream(upstreamRes.stream.pipe(Stream.interruptWhen(invalidated)), {
    status: upstreamRes.status,
    headers,
    ...(contentType ? { contentType } : {}),
  }).pipe(HttpServerResponse.mergeCookies(responseCookies));
});

const contextHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthFilesystemReadScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const workspace = Option.isSome(url)
    ? (url.value.searchParams.get("workspace") ?? undefined)
    : undefined;
  const bridge = yield* IdeBridgeService.IdeBridgeService;
  const data = yield* bridge.getContext(workspace);
  return yield* HttpServerResponse.json(data);
});

const openFileHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthFilesystemReadScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
  const decoded = decodeOpenFileRequest(rawBody);
  if (Option.isNone(decoded) || decoded.value.path.trim().length === 0) {
    return yield* HttpServerResponse.json({ error: "Invalid file path." }, { status: 400 });
  }
  const { path: filePath, line, endLine, workspacePath, preserveFocus } = decoded.value;
  const bridge = yield* IdeBridgeService.IdeBridgeService;
  return yield* bridge
    .sendCommand({
      workspacePath,
      command: "ide.openFile",
      params: {
        path: filePath,
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(preserveFocus !== undefined ? { preserveFocus } : {}),
      },
    })
    .pipe(
      Effect.flatMap(() => HttpServerResponse.json({ ok: true })),
      Effect.catchTags({
        IdeBridgeError: (error) =>
          HttpServerResponse.json({ error: error.message, code: error.code }, { status: 503 }),
      }),
    );
});

const bridgeWsHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url) || !isWebSocketUpgrade(request)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const serverConfig = yield* ServerConfig.ServerConfig;
  const remoteAddress = NodeHttpServerRequest.toIncomingMessage(request).socket.remoteAddress;
  if (!isAllowedBridgeAddress(remoteAddress, serverConfig.host)) {
    return HttpServerResponse.text("Forbidden", { status: 403 });
  }
  const bridge = yield* IdeBridgeService.IdeBridgeService;
  const token = url.value.searchParams.get("token");
  if (!token || !timingSafeTokenEquals(token, bridge.bridgeToken)) {
    return HttpServerResponse.text("Unauthorized", { status: 401 });
  }
  const client = yield* request.upgrade;
  yield* bridge.attachSocket(client);
  return HttpServerResponse.empty();
});

const fsCompleteHandler = Effect.gen(function* () {
  yield* authenticateMediaRequest(AuthFilesystemReadScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const rawPrefix = Option.isSome(url) ? (url.value.searchParams.get("prefix") ?? "").trim() : "";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const expanded =
    rawPrefix.length === 0
      ? yield* expandHomePath("~")
      : rawPrefix.startsWith("~")
        ? yield* expandHomePath(rawPrefix)
        : rawPrefix;

  const trailingSep = expanded.endsWith("/") || expanded.endsWith("\\");
  const searchDir = trailingSep ? expanded : path.dirname(expanded);
  const baseFilter = trailingSep ? "" : path.basename(expanded).toLowerCase();

  const entries = yield* fs
    .readDirectory(searchDir)
    .pipe(Effect.orElseSucceed(() => [] as Array<string>));

  const suggestions: Array<string> = [];
  for (const name of entries.toSorted((a, b) => a.localeCompare(b))) {
    if (baseFilter.length === 0 && name.startsWith(".")) continue;
    if (baseFilter.length > 0 && !name.toLowerCase().startsWith(baseFilter)) continue;
    const fullPath = path.join(searchDir, name);
    const stat = yield* fs.stat(fullPath).pipe(Effect.orElseSucceed(() => null));
    if (stat !== null && stat.type === "Directory") {
      suggestions.push(fullPath);
      if (suggestions.length >= 20) break;
    }
  }
  return yield* HttpServerResponse.json({ suggestions });
});

export const routeLayer = Layer.mergeAll(
  HttpRouter.add("GET", `${EMBEDDED_IDE_ROUTE_PREFIX}/status`, statusHandler),
  HttpRouter.add("POST", `${EMBEDDED_IDE_ROUTE_PREFIX}/ensure`, ensureHandler),
  HttpRouter.add("GET", `${EMBEDDED_IDE_ROUTE_PREFIX}/context`, contextHandler),
  HttpRouter.add("POST", `${EMBEDDED_IDE_ROUTE_PREFIX}/open-file`, openFileHandler),
  HttpRouter.add("GET", `${EMBEDDED_IDE_ROUTE_PREFIX}/fs-complete`, fsCompleteHandler),
  HttpRouter.add("GET", EMBEDDED_IDE_BRIDGE_WS_PATH, bridgeWsHandler),
  HttpRouter.add("*", EMBEDDED_IDE_PROXY_PREFIX, proxyHandler),
  HttpRouter.add("*", `${EMBEDDED_IDE_PROXY_PREFIX}/*`, proxyHandler),
);
