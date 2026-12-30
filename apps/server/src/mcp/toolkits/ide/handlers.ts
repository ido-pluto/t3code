import {
  IdeDiagnosticItemSchema,
  IdeLocationItemSchema,
  type IdeBridgeCommandName,
} from "@t3tools/contracts/embeddedIde";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as IdeBridgeService from "../../../ide/IdeBridgeService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { IdeToolkit } from "./tools.ts";

const OpenFileResultSchema = Schema.Struct({ opened: Schema.String });
const OpenDiffResultSchema = Schema.Struct({ openedDiff: Schema.String });
const RunTerminalResultSchema = Schema.Struct({ terminal: Schema.String, sent: Schema.String });
const StartDebugResultSchema = Schema.Struct({ started: Schema.Boolean });
const DiagnosticsResultSchema = Schema.Struct({
  diagnostics: Schema.Array(IdeDiagnosticItemSchema),
});
const SymbolLocationsResultSchema = Schema.Struct({
  locations: Schema.Array(IdeLocationItemSchema),
});

const decodeOpenFile = Schema.decodeUnknownOption(OpenFileResultSchema);
const decodeOpenDiff = Schema.decodeUnknownOption(OpenDiffResultSchema);
const decodeRunTerminal = Schema.decodeUnknownOption(RunTerminalResultSchema);
const decodeStartDebug = Schema.decodeUnknownOption(StartDebugResultSchema);
const decodeDiagnostics = Schema.decodeUnknownOption(DiagnosticsResultSchema);
const decodeSymbolLocations = Schema.decodeUnknownOption(SymbolLocationsResultSchema);

const runIdeCommand = Effect.fn("IdeToolkit.runIdeCommand")(function* (
  command: IdeBridgeCommandName,
  params: Readonly<Record<string, unknown>>,
  workspacePath?: string,
) {
  const bridge = yield* IdeBridgeService.IdeBridgeService;
  return yield* bridge.sendCommand({ workspacePath, command, params }).pipe(
    Effect.catchTags({
      IdeBridgeError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: error.code === "not_connected" ? "orchestration_error" : "invalid_request",
            message: error.message,
          }),
        ),
    }),
  );
});

const decodeOrFail = <A>(
  decoded: Option.Option<A>,
  command: string,
): Effect.Effect<A, OrchestratorMcpFailure> =>
  Effect.fromOption(decoded).pipe(
    Effect.tapError((cause) =>
      Effect.logDebug(`IDE command ${command} returned unexpected payload`, cause),
    ),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Embedded VS Code returned an unexpected result for ${command}.`,
        }),
    ),
  );

export const layer = McpToolAccess.toLayer(IdeToolkit, {
  ide_open_file: McpToolAccess.writesEnvironment(
    ({ path, line, endLine, preserveFocus, workspacePath }) =>
      Effect.gen(function* () {
        const raw = yield* runIdeCommand(
          "ide.openFile",
          { path, line, endLine, preserveFocus },
          workspacePath,
        );
        return yield* decodeOrFail(decodeOpenFile(raw), "ide.openFile");
      }),
  ),
  ide_open_diff: McpToolAccess.writesEnvironment(({ leftPath, rightPath, title, workspacePath }) =>
    Effect.gen(function* () {
      const raw = yield* runIdeCommand(
        "ide.openDiff",
        { leftPath, rightPath, title },
        workspacePath,
      );
      return yield* decodeOrFail(decodeOpenDiff(raw), "ide.openDiff");
    }),
  ),
  ide_run_terminal: McpToolAccess.writesEnvironment(({ command, name, cwd, workspacePath }) =>
    Effect.gen(function* () {
      const raw = yield* runIdeCommand("ide.runTerminal", { command, name, cwd }, workspacePath);
      return yield* decodeOrFail(decodeRunTerminal(raw), "ide.runTerminal");
    }),
  ),
  ide_debug_start: McpToolAccess.writesEnvironment(
    ({ configName, type, name, program, args, breakpoints, workspacePath }) =>
      Effect.gen(function* () {
        const raw = yield* runIdeCommand(
          "ide.startDebug",
          { configName, type, name, program, args, breakpoints },
          workspacePath,
        );
        return yield* decodeOrFail(decodeStartDebug(raw), "ide.startDebug");
      }),
  ),
  ide_diagnostics: McpToolAccess.reads(({ path, workspacePath }) =>
    Effect.gen(function* () {
      const raw = yield* runIdeCommand("ide.diagnostics", { path }, workspacePath);
      return yield* decodeOrFail(decodeDiagnostics(raw), "ide.diagnostics");
    }),
  ),
  ide_symbol_locations: McpToolAccess.reads(({ kind, path, line, character, workspacePath }) =>
    Effect.gen(function* () {
      const raw = yield* runIdeCommand(
        "ide.symbolLocations",
        { kind, path, line, character },
        workspacePath,
      );
      return yield* decodeOrFail(decodeSymbolLocations(raw), "ide.symbolLocations");
    }),
  ),
});
