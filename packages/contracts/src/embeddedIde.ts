import * as Schema from "effect/Schema";

export const EMBEDDED_IDE_ROUTE_PREFIX = "/api/ide" as const;
export const EMBEDDED_IDE_PROXY_PREFIX = "/api/ide/proxy" as const;
export const EMBEDDED_IDE_BRIDGE_WS_PATH = "/api/ide/bridge/ws" as const;

export const EmbeddedIdeAdapterId = Schema.Literals(["vscode"]);
export type EmbeddedIdeAdapterId = typeof EmbeddedIdeAdapterId.Type;

export const DEFAULT_EMBEDDED_IDE_ADAPTER: EmbeddedIdeAdapterId = "vscode";
export const MIN_EMBEDDED_IDE_CACHED_WORKSPACES = 1;
export const MAX_EMBEDDED_IDE_CACHED_WORKSPACES = 50;
export const DEFAULT_EMBEDDED_IDE_MIN_CACHED_WORKSPACES = 5;
export const MIN_EMBEDDED_IDE_KEEP_ALIVE_DAYS = 0;
export const MAX_EMBEDDED_IDE_KEEP_ALIVE_DAYS = 30;
export const DEFAULT_EMBEDDED_IDE_KEEP_ALIVE_DAYS = 2;

export const EmbeddedIdeAdapterStatusSchema = Schema.Struct({
  id: EmbeddedIdeAdapterId,
  label: Schema.String,
  available: Schema.Boolean,
  running: Schema.Boolean,
});
export type EmbeddedIdeAdapterStatus = typeof EmbeddedIdeAdapterStatusSchema.Type;

export const EmbeddedIdeStatusResponseSchema = Schema.Struct({
  adapters: Schema.Array(EmbeddedIdeAdapterStatusSchema),
});
export type EmbeddedIdeStatusResponse = typeof EmbeddedIdeStatusResponseSchema.Type;

export const EmbeddedIdeEnsureRequestSchema = Schema.Struct({
  adapter: Schema.optional(EmbeddedIdeAdapterId),
  folder: Schema.optional(Schema.String),
});
export type EmbeddedIdeEnsureRequest = typeof EmbeddedIdeEnsureRequestSchema.Type;

export const EmbeddedIdeEnsureResponseSchema = Schema.Struct({
  adapter: EmbeddedIdeAdapterId,
  proxyPath: Schema.String,
  token: Schema.String,
  /** Relative path under the environment's HTTP origin, including connection token and folder query. */
  entryPath: Schema.String,
  /** Loopback port on the environment where the embedded IDE server listens (for desktop loopback tunneling). */
  port: Schema.optionalKey(Schema.Number),
});
export type EmbeddedIdeEnsureResponse = typeof EmbeddedIdeEnsureResponseSchema.Type;

export const IdeSelectionSchema = Schema.Struct({
  startLine: Schema.Number,
  endLine: Schema.Number,
  text: Schema.String,
});
export type IdeSelection = typeof IdeSelectionSchema.Type;

export const IdeEditorContextSchema = Schema.Struct({
  workspacePath: Schema.String,
  activeFile: Schema.NullOr(Schema.String),
  relativePath: Schema.NullOr(Schema.String),
  languageId: Schema.NullOr(Schema.String),
  selection: Schema.NullOr(IdeSelectionSchema),
  openFiles: Schema.Array(Schema.String),
  updatedAt: Schema.String,
});
export type IdeEditorContext = typeof IdeEditorContextSchema.Type;

export const IdeContextResponseSchema = Schema.Struct({
  connected: Schema.Boolean,
  context: Schema.NullOr(IdeEditorContextSchema),
});
export type IdeContextResponse = typeof IdeContextResponseSchema.Type;

export const IdeOpenFileRequestSchema = Schema.Struct({
  path: Schema.String,
  line: Schema.optional(Schema.Number),
  endLine: Schema.optional(Schema.Number),
  workspacePath: Schema.optional(Schema.String),
  preserveFocus: Schema.optional(Schema.Boolean),
});
export type IdeOpenFileRequest = typeof IdeOpenFileRequestSchema.Type;

export const IdeDiagnosticItemSchema = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
  character: Schema.Number,
  severity: Schema.Literals(["error", "warning", "info", "hint"]),
  message: Schema.String,
  source: Schema.optionalKey(Schema.String),
});
export type IdeDiagnosticItem = typeof IdeDiagnosticItemSchema.Type;

export const IdeLocationItemSchema = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
  character: Schema.Number,
});
export type IdeLocationItem = typeof IdeLocationItemSchema.Type;

export const IdeBridgeCommandName = Schema.Literals([
  "ide.openFile",
  "ide.openDiff",
  "ide.runTerminal",
  "ide.startDebug",
  "ide.diagnostics",
  "ide.symbolLocations",
]);
export type IdeBridgeCommandName = typeof IdeBridgeCommandName.Type;
