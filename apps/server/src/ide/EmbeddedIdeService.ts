import * as NodeURL from "node:url";
import {
  DEFAULT_EMBEDDED_IDE_ADAPTER,
  EMBEDDED_IDE_BRIDGE_WS_PATH,
  EMBEDDED_IDE_PROXY_PREFIX,
  type EmbeddedIdeAdapterId,
  type EmbeddedIdeAdapterStatus,
  type EmbeddedIdeEnsureResponse,
} from "@t3tools/contracts/embeddedIde";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { expandHomePath } from "../os-jank.ts";
import {
  EMBEDDED_IDE_ADAPTERS,
  getEmbeddedIdeAdapter,
  type EmbeddedIdeAdapter,
} from "./EmbeddedIdeAdapter.ts";
import * as IdeBridgeService from "./IdeBridgeService.ts";

export class EmbeddedIdeError extends Schema.TaggedError<EmbeddedIdeError>()("EmbeddedIdeError", {
  adapter: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface RunningEmbeddedIde {
  readonly adapter: EmbeddedIdeAdapterId;
  readonly port: number;
  readonly origin: string;
  readonly basePath: string;
  readonly token: string;
}

interface ManagedIdeProcess {
  readonly info: RunningEmbeddedIde;
  readonly scope: Scope.Closeable;
}

const STARTUP_TIMEOUT = "20 seconds";
const URL_READY_PATTERN = /http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/u;
// Prefer a stable loopback port so tunneled desktop webviews keep the same origin (and therefore
// persistent IndexedDB, themes, and Settings Sync accounts) across server restarts.
const PREFERRED_IDE_LOOPBACK_PORT: Readonly<Record<EmbeddedIdeAdapterId, number>> = {
  vscode: 37740,
};

const DESKTOP_ONLY_VSCODE_SETTING_PREFIXES = ["update.", "remote.", "chat."] as const;

const DESKTOP_ONLY_VSCODE_SETTING_KEYS = new Set([
  "window.titleBarStyle",
  "window.nativeTabs",
  "window.customTitleBarVisibility",
  "window.zoomLevel",
  "window.menuBarVisibility",
  "window.openFilesInNewWindow",
  "window.openFoldersInNewWindow",
  "window.restoreWindows",
  "extensions.autoUpdate",
  "extensions.autoCheckUpdates",
]);

const EMBEDDED_WEB_REQUIRED_OVERRIDES: Readonly<Record<string, unknown>> = {
  "workbench.secondarySideBar.defaultVisibility": "hidden",
  "workbench.startupEditor": "none",
  "chat.disableAIFeatures": true,
  "chat.commandCenter.enabled": false,
  "security.workspace.trust.enabled": false,
  "window.autoDetectColorScheme": false,
};

const JsonRecordFromString = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonRecord = Schema.decodeUnknownOption(JsonRecordFromString);
const encodeJsonRecord = Schema.encodeSync(JsonRecordFromString);

/** Strips JSONC line/block comments and trailing commas without mangling strings. */
function stripJsoncComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      if (i < input.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/gu, "$1");
}

function parseDesktopVsCodeSettings(raw: string): Record<string, unknown> | null {
  const decoded = decodeJsonRecord(stripJsoncComments(raw));
  return Option.isSome(decoded) ? { ...decoded.value } : null;
}

function sanitizeMachineSettings(
  parsed: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (
      DESKTOP_ONLY_VSCODE_SETTING_KEYS.has(key) ||
      DESKTOP_ONLY_VSCODE_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return {
    ...sanitized,
    ...EMBEDDED_WEB_REQUIRED_OVERRIDES,
  };
}

function extractWebWorkbenchDefaults(
  parsed: Readonly<Record<string, unknown>> | null,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    "workbench.colorTheme": "Dark+",
  };
  if (!parsed) {
    return { ...base, ...EMBEDDED_WEB_REQUIRED_OVERRIDES };
  }
  return {
    ...base,
    ...sanitizeMachineSettings(parsed),
  };
}

const generateToken = Effect.sync(() => {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
});

export class EmbeddedIdeService extends Context.Service<
  EmbeddedIdeService,
  {
    readonly status: () => Effect.Effect<ReadonlyArray<EmbeddedIdeAdapterStatus>>;
    readonly ensureRunning: (input: {
      readonly adapter?: EmbeddedIdeAdapterId | undefined;
      readonly folder?: string | undefined;
    }) => Effect.Effect<EmbeddedIdeEnsureResponse, EmbeddedIdeError>;
    readonly getRunning: (
      adapter?: EmbeddedIdeAdapterId,
    ) => Effect.Effect<RunningEmbeddedIde | null>;
    readonly getWebConfigurationDefaults: () => Effect.Effect<Readonly<Record<string, unknown>>>;
  }
>()("t3/ide/EmbeddedIdeService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const config = yield* ServerConfig.ServerConfig;
  const bridge = yield* IdeBridgeService.IdeBridgeService;
  const serviceScope = yield* Effect.scope;
  const gate = Semaphore.makeUnsafe(1);
  const running = new Map<EmbeddedIdeAdapterId, ManagedIdeProcess>();
  let cachedWebDefaults: Record<string, unknown> = {
    "workbench.colorTheme": "Default Dark Modern",
  };

  const ideDataRoot = path.join(config.stateDir, "ide");
  const vsCodeServerDataDir = path.join(ideDataRoot, "vscode-data");
  const bridgeConfigPath = path.join(ideDataRoot, "bridge.json");

  const resolveBridgeHost = (): string => {
    const raw = config.host?.trim();
    if (!raw || raw === "0.0.0.0") return "127.0.0.1";
    if (raw === "::" || raw === "[::]") return "[::1]";
    if (raw.includes(":") && !raw.startsWith("[")) return `[${raw}]`;
    return raw;
  };

  const syncLocalVsCodeProfile = Effect.fn("EmbeddedIdeService.syncLocalVsCodeProfile")(
    function* () {
      const platform = yield* HostProcess.Platform;
      const serverExtRoot = path.join(vsCodeServerDataDir, "extensions");
      yield* fs.makeDirectory(serverExtRoot, { recursive: true }).pipe(Effect.ignore);

      let extensionsChanged = false;

      // 1. Link our companion bridge extension (packaged dist path first, then monorepo dev path)
      const moduleDir = path.dirname(NodeURL.fileURLToPath(import.meta.url));
      const candidateExtDirs = [
        path.resolve(moduleDir, "./t3code-ide-bridge"),
        path.resolve(moduleDir, "../t3code-ide-bridge"),
        path.resolve(moduleDir, "../../../../extensions/t3code-ide-bridge"),
      ];
      let repoExtDir: string | null = null;
      for (const candidate of candidateExtDirs) {
        const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
        if (exists) {
          repoExtDir = candidate;
          break;
        }
      }
      if (repoExtDir !== null) {
        const bridgeTarget = path.join(serverExtRoot, "t3code.t3code-ide-bridge-0.1.0");
        const insideAsar = repoExtDir.includes(".asar");
        if (insideAsar) {
          // External VS Code Server Node cannot read symlinks pointing inside Electron's app.asar.
          const isSymlink = yield* fs.readLink(bridgeTarget).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          const bundledEntry = yield* fs
            .readFileString(path.join(repoExtDir, "dist", "extension.cjs"))
            .pipe(Effect.orElseSucceed(() => null));
          const extractedEntry = yield* fs
            .readFileString(path.join(bridgeTarget, "dist", "extension.cjs"))
            .pipe(Effect.orElseSucceed(() => null));
          if (isSymlink || extractedEntry === null || bundledEntry !== extractedEntry) {
            yield* fs.remove(bridgeTarget, { recursive: true, force: true }).pipe(Effect.ignore);
            yield* fs.copy(repoExtDir, bridgeTarget).pipe(Effect.ignore);
            extensionsChanged = true;
          }
        } else {
          const exists = yield* fs.exists(bridgeTarget).pipe(Effect.orElseSucceed(() => false));
          if (!exists) {
            yield* fs.symlink(repoExtDir, bridgeTarget).pipe(Effect.ignore);
            extensionsChanged = true;
          }
        }
      }

      // 2. Link the user's local VS Code extensions (~/.vscode/extensions/*) into T3's isolated
      //    server-data-dir so embedded VS Code inherits themes/icons/extensions without touching
      //    ~/.vscode-server used by Remote-SSH.
      const localExtRoot = yield* expandHomePath("~/.vscode/extensions").pipe(
        Effect.provideService(Path.Path, path),
      );
      const localExtEntries = yield* fs
        .readDirectory(localExtRoot)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const entry of localExtEntries) {
        if (entry.startsWith(".") || entry === "extensions.json") continue;
        const src = path.join(localExtRoot, entry);
        const dst = path.join(serverExtRoot, entry);
        const dstExists = yield* fs.exists(dst).pipe(Effect.orElseSucceed(() => false));
        if (dstExists) continue;
        const stat = yield* fs.stat(src).pipe(Effect.orElseSucceed(() => null));
        if (stat === null || stat.type !== "Directory") continue;
        yield* fs.symlink(src, dst).pipe(Effect.ignore);
        extensionsChanged = true;
      }

      // Force VS Code Server to re-index newly linked extensions on startup.
      if (extensionsChanged) {
        yield* fs.remove(path.join(serverExtRoot, "extensions.json")).pipe(Effect.ignore);
      }

      // 3. Mirror the user's desktop VS Code settings.json and keybindings.json into T3's isolated
      //    server-data-dir (never touching ~/.vscode-server/data/Machine/settings.json).
      const localUserDir =
        platform === "darwin"
          ? yield* expandHomePath("~/Library/Application Support/Code/User").pipe(
              Effect.provideService(Path.Path, path),
            )
          : platform === "linux"
            ? yield* expandHomePath("~/.config/Code/User").pipe(
                Effect.provideService(Path.Path, path),
              )
            : null;
      if (localUserDir !== null) {
        const localSettingsPath = path.join(localUserDir, "settings.json");
        const localSettingsRaw = yield* fs
          .readFileString(localSettingsPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (localSettingsRaw !== null) {
          const parsed = parseDesktopVsCodeSettings(localSettingsRaw);
          cachedWebDefaults = extractWebWorkbenchDefaults(parsed);
          const sanitizedText =
            parsed !== null ? encodeJsonRecord(sanitizeMachineSettings(parsed)) : localSettingsRaw;
          const targetSettingsPaths = [
            path.join(vsCodeServerDataDir, "data", "Machine", "settings.json"),
            path.join(vsCodeServerDataDir, "data", "User", "settings.json"),
          ];
          for (const targetPath of targetSettingsPaths) {
            yield* fs
              .makeDirectory(path.dirname(targetPath), { recursive: true })
              .pipe(Effect.ignore);
            yield* fs.writeFileString(targetPath, sanitizedText).pipe(Effect.ignore);
          }
        }
        const localKeybindingsPath = path.join(localUserDir, "keybindings.json");
        const localKeybindingsRaw = yield* fs
          .readFileString(localKeybindingsPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (localKeybindingsRaw !== null) {
          const targetKeybindingsPath = path.join(
            vsCodeServerDataDir,
            "data",
            "User",
            "keybindings.json",
          );
          yield* fs
            .makeDirectory(path.dirname(targetKeybindingsPath), { recursive: true })
            .pipe(Effect.ignore);
          yield* fs.writeFileString(targetKeybindingsPath, localKeybindingsRaw).pipe(Effect.ignore);
        }
      }

      // 4. Write bridge connection details to a 0600 file rather than passing the secret token in
      //    environment variables inherited by integrated terminals and repo scripts.
      yield* fs.makeDirectory(ideDataRoot, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
      const bridgePayload = encodeJsonRecord({
        url: `ws://${resolveBridgeHost()}:${config.port}${EMBEDDED_IDE_BRIDGE_WS_PATH}`,
        token: bridge.bridgeToken,
      });
      yield* fs.writeFileString(bridgeConfigPath, bridgePayload).pipe(Effect.ignore);
      yield* fs.chmod(bridgeConfigPath, 0o600).pipe(Effect.ignore);
    },
  );

  const stopManaged = Effect.fn("EmbeddedIdeService.stopManaged")(function* (
    adapterId: EmbeddedIdeAdapterId,
  ) {
    const existing = running.get(adapterId);
    if (!existing) return;
    running.delete(adapterId);
    yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
  });

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.suspend(() =>
      Effect.forEach([...running.keys()], (id) => stopManaged(id), { discard: true }),
    ),
  );

  const spawnAdapter = Effect.fn("EmbeddedIdeService.spawnAdapter")(function* (
    adapter: EmbeddedIdeAdapter,
  ) {
    const executable = yield* adapter
      .resolveExecutable()
      .pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
    if (executable === null) {
      return yield* new EmbeddedIdeError({
        adapter: adapter.id,
        message: `${adapter.label} CLI was not found on this environment.`,
      });
    }
    const preferredPort = PREFERRED_IDE_LOOPBACK_PORT[adapter.id];
    const preferredFree = yield* net
      .canListenOnHost(preferredPort, "127.0.0.1")
      .pipe(Effect.orElseSucceed(() => false));
    const port = preferredFree
      ? preferredPort
      : yield* net.reserveLoopbackPort("127.0.0.1").pipe(
          Effect.mapError(
            (cause) =>
              new EmbeddedIdeError({
                adapter: adapter.id,
                message: "Could not allocate a local port for the embedded IDE server.",
                cause,
              }),
          ),
        );
    const token = yield* generateToken;
    const basePath = `${EMBEDDED_IDE_PROXY_PREFIX}/${adapter.id}`;
    const spec = adapter.buildSpawnSpec({
      executable,
      port,
      token,
      basePath,
      serverDataDir: vsCodeServerDataDir,
    });
    yield* syncLocalVsCodeProfile();

    const procScope = yield* Scope.fork(serviceScope);
    const isWindowsCmd = /\.(?:cmd|bat)$/iu.test(spec.command);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spec.command, spec.args, {
          stdout: "pipe",
          stderr: "pipe",
          extendEnv: true,
          ...(isWindowsCmd ? { shell: true } : {}),
          env: {
            T3CODE_IDE_BRIDGE_CONFIG: bridgeConfigPath,
          },
        }),
      )
      .pipe(
        Scope.provide(procScope),
        Effect.mapError(
          (cause) =>
            new EmbeddedIdeError({
              adapter: adapter.id,
              message: `Failed to start ${adapter.label} web server.`,
              cause,
            }),
        ),
      );

    const waitForReady = Stream.merge(child.stdout, child.stderr).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => URL_READY_PATTERN.test(line)),
      Stream.runHead,
      Effect.timeoutOption(STARTUP_TIMEOUT),
    );

    const readyLine = yield* waitForReady.pipe(
      Effect.onError(() => Scope.close(procScope, Exit.void).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) =>
          new EmbeddedIdeError({
            adapter: adapter.id,
            message: `Failed while waiting for ${adapter.label} web server output.`,
            cause,
          }),
      ),
    );

    const actualPort =
      readyLine._tag === "Some" && readyLine.value._tag === "Some"
        ? Number(URL_READY_PATTERN.exec(readyLine.value.value)?.[1] ?? port)
        : port;

    const isListening = yield* net.hasListenerOnHost(actualPort, "127.0.0.1");
    if (!isListening) {
      yield* Scope.close(procScope, Exit.void).pipe(Effect.ignore);
      return yield* new EmbeddedIdeError({
        adapter: adapter.id,
        message: `${adapter.label} web server did not become reachable within ${STARTUP_TIMEOUT}.`,
      });
    }

    const info: RunningEmbeddedIde = {
      adapter: adapter.id,
      port: actualPort,
      origin: `http://127.0.0.1:${actualPort}`,
      basePath,
      token,
    };
    const managed: ManagedIdeProcess = { info, scope: procScope };
    running.set(adapter.id, managed);

    // Watch process exit so the map stays accurate if the server crashes or is stopped externally.
    yield* child.exitCode.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (running.get(adapter.id) === managed) {
            running.delete(adapter.id);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkIn(serviceScope),
    );

    // Drain remaining stdout/stderr so pipes never block the child process.
    yield* Stream.merge(child.stdout, child.stderr).pipe(
      Stream.runDrain,
      Effect.ignore,
      Effect.forkIn(serviceScope),
    );

    return info;
  });

  const status: EmbeddedIdeService["Service"]["status"] = () =>
    Effect.forEach(EMBEDDED_IDE_ADAPTERS, (adapter) =>
      Effect.gen(function* () {
        const executable = yield* adapter
          .resolveExecutable()
          .pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
        return {
          id: adapter.id,
          label: adapter.label,
          available: executable !== null,
          running: running.has(adapter.id),
        };
      }),
    );

  const ensureRunning: EmbeddedIdeService["Service"]["ensureRunning"] = (input) =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        const adapterId = input.adapter ?? DEFAULT_EMBEDDED_IDE_ADAPTER;
        const adapter = getEmbeddedIdeAdapter(adapterId);
        if (!adapter) {
          return yield* new EmbeddedIdeError({
            adapter: adapterId,
            message: `Unknown embedded IDE adapter: ${adapterId}.`,
          });
        }
        let info = running.get(adapterId)?.info ?? null;
        if (info !== null) {
          const alive = yield* net.hasListenerOnHost(info.port, "127.0.0.1");
          if (!alive) {
            yield* stopManaged(adapterId);
            info = null;
          }
        }
        if (info === null) {
          info = yield* spawnAdapter(adapter);
        }
        const query = adapter.buildEntryQuery({ token: info.token, folder: input.folder });
        return {
          adapter: info.adapter,
          proxyPath: info.basePath,
          token: info.token,
          entryPath: query.length > 0 ? `${info.basePath}/?${query}` : `${info.basePath}/`,
          port: info.port,
        };
      }),
    );

  const getRunning: EmbeddedIdeService["Service"]["getRunning"] = (adapter) =>
    Effect.sync(() => running.get(adapter ?? DEFAULT_EMBEDDED_IDE_ADAPTER)?.info ?? null);

  const getWebConfigurationDefaults: EmbeddedIdeService["Service"]["getWebConfigurationDefaults"] =
    () => Effect.sync(() => cachedWebDefaults);

  return EmbeddedIdeService.of({
    status,
    ensureRunning,
    getRunning,
    getWebConfigurationDefaults,
  });
});

export const layer = Layer.effect(EmbeddedIdeService, make);
