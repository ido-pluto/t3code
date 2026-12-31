import {
  EMBEDDED_IDE_ROUTE_PREFIX,
  EmbeddedIdeEnsureResponseSchema,
  IdeContextResponseSchema,
  type EmbeddedIdeAdapterId,
  type IdeContextResponse,
} from "@t3tools/contracts/embeddedIde";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";

const decodeEnsureResponse = Schema.decodeUnknownOption(EmbeddedIdeEnsureResponseSchema);
const decodeContextResponse = Schema.decodeUnknownOption(IdeContextResponseSchema);

const embeddedIdeAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: EMBEDDED_IDE_ROUTE_PREFIX });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`embedded-ide-access:${environmentId}`)),
);

export interface ResolvedEmbeddedIdeFrame {
  readonly url: string;
  /** Direct loopback URL on the environment for Electron's authenticated loopback tunnel. */
  readonly tunnelUrl: string | null;
  readonly adapter: EmbeddedIdeAdapterId;
}

export async function ensureEmbeddedIdeFrameUrl(input: {
  readonly environmentId: EnvironmentId;
  readonly adapter: EmbeddedIdeAdapterId;
  readonly folderPath: string;
}): Promise<ResolvedEmbeddedIdeFrame> {
  const atom = embeddedIdeAccessAtom(input.environmentId);
  appAtomRegistry.refresh(atom);
  const access = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
  if (access === null) {
    throw new Error("Environment connection is not available.");
  }

  const ensureUrl = new URL(`${access.httpBase}/ensure`);
  for (const [key, value] of Object.entries(access.query)) {
    ensureUrl.searchParams.set(key, value);
  }

  const response = await fetch(ensureUrl.toString(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: access.credentials ? "include" : "omit",
    body: JSON.stringify({
      adapter: input.adapter,
      folder: input.folderPath,
    }),
  });

  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      payload !== null &&
      typeof payload === "object" &&
      "error" in payload &&
      typeof payload.error === "string"
        ? payload.error
        : `Embedded IDE server returned HTTP ${response.status}.`;
    throw new Error(message);
  }

  const decoded = decodeEnsureResponse(payload);
  if (Option.isNone(decoded)) {
    throw new Error("Embedded IDE server returned an unexpected response.");
  }

  const normalizedBase = access.httpBase.replace(/\/+$/u, "");
  const frameUrl = decoded.value.entryPath.startsWith(EMBEDDED_IDE_ROUTE_PREFIX)
    ? new URL(`${normalizedBase}${decoded.value.entryPath.slice(EMBEDDED_IDE_ROUTE_PREFIX.length)}`)
    : new URL(decoded.value.entryPath, new URL(access.httpBase).origin);
  for (const [key, value] of Object.entries(access.query)) {
    frameUrl.searchParams.set(key, value);
  }

  const tunnelUrl =
    decoded.value.port !== undefined
      ? new URL(decoded.value.entryPath, `http://127.0.0.1:${decoded.value.port}`).toString()
      : null;

  return {
    url: frameUrl.toString(),
    tunnelUrl,
    adapter: decoded.value.adapter,
  };
}

async function resolveAccess(
  environmentId: EnvironmentId,
  options?: { readonly forceRefresh?: boolean; readonly timeout?: "5 seconds" | "10 seconds" },
) {
  const atom = embeddedIdeAccessAtom(environmentId);
  if (options?.forceRefresh) {
    appAtomRegistry.refresh(atom);
  }
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout(options?.timeout ?? "5 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}

export async function fetchEmbeddedIdeContext(input: {
  readonly environmentId: EnvironmentId;
  readonly workspacePath: string;
}): Promise<IdeContextResponse> {
  const attempt = async (forceRefresh: boolean): Promise<Response | null> => {
    const access = await resolveAccess(input.environmentId, { forceRefresh });
    if (access === null) return null;
    const url = new URL(`${access.httpBase}/context`);
    url.searchParams.set("workspace", input.workspacePath);
    for (const [key, value] of Object.entries(access.query)) {
      url.searchParams.set(key, value);
    }
    return fetch(url.toString(), {
      method: "GET",
      credentials: access.credentials ? "include" : "omit",
    });
  };

  let response = await attempt(false);
  if (response?.status === 401) {
    // Re-mint expired short-lived wsTicket (5 min TTL) on bearer-auth remote environments.
    response = await attempt(true);
  }
  if (!response || !response.ok) {
    return { connected: false, context: null };
  }
  const payload: unknown = await response.json().catch(() => null);
  const decoded = decodeContextResponse(payload);
  return Option.isSome(decoded) ? decoded.value : { connected: false, context: null };
}

export async function fetchIdeDirectorySuggestions(input: {
  readonly environmentId: EnvironmentId;
  readonly prefix: string;
}): Promise<ReadonlyArray<string>> {
  const attempt = async (forceRefresh: boolean): Promise<Response | null> => {
    const access = await resolveAccess(input.environmentId, { forceRefresh });
    if (access === null) return null;
    const url = new URL(`${access.httpBase}/fs-complete`);
    url.searchParams.set("prefix", input.prefix);
    for (const [key, value] of Object.entries(access.query)) {
      url.searchParams.set(key, value);
    }
    return fetch(url.toString(), {
      method: "GET",
      credentials: access.credentials ? "include" : "omit",
    });
  };

  let response = await attempt(false);
  if (response?.status === 401) {
    response = await attempt(true);
  }
  if (!response || !response.ok) return [];
  const payload: unknown = await response.json().catch(() => null);
  if (
    payload !== null &&
    typeof payload === "object" &&
    "suggestions" in payload &&
    Array.isArray(payload.suggestions)
  ) {
    return payload.suggestions.filter((item): item is string => typeof item === "string");
  }
  return [];
}

export type OpenFileInEmbeddedIdeResult = "ok" | "not_connected" | "failed";

export async function openFileInEmbeddedIde(input: {
  readonly environmentId: EnvironmentId;
  readonly path: string;
  readonly line?: number | null | undefined;
  readonly endLine?: number | null | undefined;
  readonly workspacePath?: string | null | undefined;
  readonly preserveFocus?: boolean | undefined;
}): Promise<OpenFileInEmbeddedIdeResult> {
  const attempt = async (forceRefresh: boolean): Promise<Response | null> => {
    const access = await resolveAccess(input.environmentId, { forceRefresh });
    if (access === null) return null;
    const url = new URL(`${access.httpBase}/open-file`);
    for (const [key, value] of Object.entries(access.query)) {
      url.searchParams.set(key, value);
    }
    return fetch(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: access.credentials ? "include" : "omit",
      body: JSON.stringify({
        path: input.path,
        ...(typeof input.line === "number" && input.line >= 1 ? { line: input.line } : {}),
        ...(typeof input.endLine === "number" && input.endLine >= 1
          ? { endLine: input.endLine }
          : {}),
        ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
        ...(input.preserveFocus !== undefined ? { preserveFocus: input.preserveFocus } : {}),
      }),
    });
  };

  let response = await attempt(false);
  if (response?.status === 401) {
    response = await attempt(true);
  }
  if (!response) return "not_connected";
  if (response.ok) return "ok";
  const payload: unknown = await response.json().catch(() => null);
  if (
    payload !== null &&
    typeof payload === "object" &&
    "code" in payload &&
    payload.code === "not_connected"
  ) {
    return "not_connected";
  }
  return "failed";
}
