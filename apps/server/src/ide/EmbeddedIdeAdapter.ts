import type { EmbeddedIdeAdapterId } from "@t3tools/contracts/embeddedIde";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface EmbeddedIdeSpawnSpec {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/**
 * Abstraction for an IDE backend that can be served over HTTP/WebSocket and embedded inside T3 Code.
 * Additional VS Code-compatible or web-capable IDE adapters (e.g. code-server, Cursor, Antigravity)
 * can be added here without changing the server proxy or client split layout.
 */
export interface EmbeddedIdeAdapter {
  readonly id: EmbeddedIdeAdapterId;
  readonly label: string;
  readonly resolveExecutable: () => Effect.Effect<
    string | null,
    never,
    FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly buildSpawnSpec: (input: {
    readonly executable: string;
    readonly port: number;
    readonly token: string;
    readonly basePath: string;
    readonly serverDataDir?: string | undefined;
  }) => EmbeddedIdeSpawnSpec;
  readonly buildEntryQuery: (input: {
    readonly token: string;
    readonly folder?: string | undefined;
  }) => string;
}

const MACOS_VSCODE_CLI_PATHS = [
  "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
  "/usr/local/bin/code",
  "/opt/homebrew/bin/code",
] as const;

const LINUX_VSCODE_CLI_PATHS = ["/usr/bin/code", "/usr/local/bin/code", "/snap/bin/code"] as const;

const resolveFromPath = Effect.fn("EmbeddedIdeAdapter.resolveFromPath")(function* (binary: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const lookup = platform === "win32" ? "where" : "which";
  const output = yield* spawner
    .string(ChildProcess.make(lookup, [binary], { stderr: "ignore" }))
    .pipe(Effect.orElseSucceed(() => ""));
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (platform === "win32") {
    const winPreferred = lines.find((line) => /\.(?:exe|cmd|bat)$/iu.test(line));
    return winPreferred ?? lines[0] ?? null;
  }
  return lines[0] ?? null;
});

const resolveVsCodeExecutable = Effect.fn("EmbeddedIdeAdapter.resolveVsCodeExecutable")(
  function* () {
    const fromPath = yield* resolveFromPath("code");
    if (fromPath !== null) return fromPath;
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const candidates =
      platform === "darwin"
        ? MACOS_VSCODE_CLI_PATHS
        : platform === "linux"
          ? LINUX_VSCODE_CLI_PATHS
          : [];
    for (const candidate of candidates) {
      const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      if (exists) return candidate;
    }
    return null;
  },
);

const vsCodeServeWebAdapter: EmbeddedIdeAdapter = {
  id: "vscode",
  label: "VS Code",
  resolveExecutable: resolveVsCodeExecutable,
  buildSpawnSpec: ({ executable, port, basePath, serverDataDir }) => ({
    command: executable,
    args: [
      "serve-web",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      // T3 Code's authenticated reverse proxy guards all requests to this loopback-only server;
      // code-tunnel has a known bug combining --connection-token with --server-base-path (403).
      "--without-connection-token",
      "--server-base-path",
      basePath,
      ...(serverDataDir ? ["--server-data-dir", serverDataDir] : []),
      "--accept-server-license-terms",
      "--disable-telemetry",
    ],
  }),
  buildEntryQuery: ({ folder }) => {
    const params = new URLSearchParams();
    if (folder && folder.trim().length > 0) {
      params.set("folder", folder.trim());
    }
    return params.toString();
  },
};

export const EMBEDDED_IDE_ADAPTERS: ReadonlyArray<EmbeddedIdeAdapter> = [vsCodeServeWebAdapter];

export const getEmbeddedIdeAdapter = (id: EmbeddedIdeAdapterId): EmbeddedIdeAdapter | undefined =>
  EMBEDDED_IDE_ADAPTERS.find((adapter) => adapter.id === id);
