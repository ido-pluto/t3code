import { IdeDiagnosticItemSchema, IdeLocationItemSchema } from "@t3tools/contracts/embeddedIde";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as IdeBridgeService from "../../../ide/IdeBridgeService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    IdeBridgeService.IdeBridgeService,
  ],
};

const IdeOpenFileTool = Tool.make("ide_open_file", {
  ...shared,
  description:
    "Open a file inside the user's embedded VS Code pane and optionally jump to and highlight a line range so the user can follow along live.",
  parameters: Schema.Struct({
    path: Schema.String.annotate({ description: "Absolute or workspace-relative file path." }),
    line: Schema.optionalKey(
      Schema.Number.annotate({ description: "1-based start line to reveal and select." }),
    ),
    endLine: Schema.optionalKey(
      Schema.Number.annotate({ description: "1-based end line to select." }),
    ),
    preserveFocus: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Keep focus out of the editor when true." }),
    ),
    workspacePath: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    opened: Schema.String,
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

const IdeOpenDiffTool = Tool.make("ide_open_diff", {
  ...shared,
  description:
    "Open a side-by-side diff view between two files inside the user's embedded VS Code.",
  parameters: Schema.Struct({
    leftPath: Schema.String.annotate({ description: "Left (original) file path." }),
    rightPath: Schema.String.annotate({ description: "Right (modified) file path." }),
    title: Schema.optionalKey(Schema.String.annotate({ description: "Optional diff tab title." })),
    workspacePath: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    openedDiff: Schema.String,
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

const IdeRunTerminalTool = Tool.make("ide_run_terminal", {
  ...shared,
  description:
    "Send a command to VS Code's integrated terminal and show it live so the user can watch execution or debugging output.",
  parameters: Schema.Struct({
    command: Schema.String.annotate({ description: "Shell command to run in VS Code terminal." }),
    name: Schema.optionalKey(Schema.String.annotate({ description: "Terminal tab name." })),
    cwd: Schema.optionalKey(Schema.String.annotate({ description: "Working directory." })),
    workspacePath: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    terminal: Schema.String,
    sent: Schema.String,
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

const IdeDebugStartTool = Tool.make("ide_debug_start", {
  ...shared,
  description:
    "Optionally place source breakpoints and start a live debugging session inside the user's embedded VS Code.",
  parameters: Schema.Struct({
    configName: Schema.optionalKey(
      Schema.String.annotate({
        description: "Existing launch.json configuration name to start.",
      }),
    ),
    type: Schema.optionalKey(
      Schema.String.annotate({ description: "Debugger type (default: node)." }),
    ),
    name: Schema.optionalKey(Schema.String.annotate({ description: "Debug session label." })),
    program: Schema.optionalKey(
      Schema.String.annotate({ description: "Entry script path when not using configName." }),
    ),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    breakpoints: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          file: Schema.String,
          line: Schema.Number,
          condition: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
    workspacePath: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    started: Schema.Boolean,
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

const IdeDiagnosticsTool = Tool.make("ide_diagnostics", {
  ...shared,
  description:
    "Read live TypeScript, linter, and language-server diagnostics (errors/warnings) from the user's embedded VS Code.",
  parameters: Schema.Struct({
    path: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional file path to filter diagnostics." }),
    ),
    workspacePath: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    diagnostics: Schema.Array(IdeDiagnosticItemSchema),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const IdeSymbolLocationsTool = Tool.make("ide_symbol_locations", {
  ...shared,
  description:
    "Query VS Code's language server for symbol definitions or references at a file position.",
  parameters: Schema.Struct({
    kind: Schema.Literals(["definition", "references"]),
    path: Schema.String.annotate({ description: "File path." }),
    line: Schema.Number.annotate({ description: "1-based line number." }),
    character: Schema.Number.annotate({ description: "1-based column number." }),
    workspacePath: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    locations: Schema.Array(IdeLocationItemSchema),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const IdeToolkit = Toolkit.make(
  IdeOpenFileTool,
  IdeOpenDiffTool,
  IdeRunTerminalTool,
  IdeDebugStartTool,
  IdeDiagnosticsTool,
  IdeSymbolLocationsTool,
);
