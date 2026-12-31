// Zero-dependency CommonJS VS Code extension bridging embedded VS Code with T3 Code's server.
// Loaded automatically when VS Code Server starts with T3CODE_IDE_BRIDGE_URL + T3CODE_IDE_BRIDGE_TOKEN.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const MAX_SELECTION_CHARS = 12_000;
const DEBOUNCE_MS = 150;

/** @type {WebSocket | null} */
let ws = null;
/** @type {NodeJS.Timeout | null} */
let reconnectTimer = null;
/** @type {NodeJS.Timeout | null} */
let contextTimer = null;
let disposed = false;
let reconnectDelayMs = 500;
/** @type {Map<string, vscode.Terminal>} */
const namedTerminals = new Map();
/** @type {vscode.TextEditorDecorationType | null} */
let revealHighlightDecoration = null;
/** @type {NodeJS.Timeout | null} */
let revealHighlightTimer = null;

function flashRevealedRange(editor, range) {
  if (revealHighlightTimer) {
    clearTimeout(revealHighlightTimer);
    revealHighlightTimer = null;
  }
  if (revealHighlightDecoration) {
    revealHighlightDecoration.dispose();
    revealHighlightDecoration = null;
  }
  const decoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("editor.rangeHighlightBackground"),
  });
  revealHighlightDecoration = decoration;
  editor.setDecorations(decoration, [range]);
  revealHighlightTimer = setTimeout(() => {
    revealHighlightTimer = null;
    if (revealHighlightDecoration === decoration) {
      revealHighlightDecoration = null;
    }
    decoration.dispose();
  }, 1500);
}

function currentWorkspacePath() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? folder.uri.fsPath : "";
}

function buildEditorContext() {
  const workspacePath = currentWorkspacePath();
  const editor = vscode.window.activeTextEditor;
  let activeFile = null;
  let relativePath = null;
  let languageId = null;
  let selection = null;

  if (editor && (editor.document.uri.scheme === "file" || editor.document.uri.scheme === "git")) {
    const isGitHead = editor.document.uri.scheme === "git";
    activeFile = editor.document.uri.fsPath;
    const baseRelative = workspacePath
      ? path.relative(workspacePath, activeFile)
      : path.basename(activeFile);
    relativePath = isGitHead ? `${baseRelative} (git HEAD)` : baseRelative;
    languageId = editor.document.languageId;
    const sel = editor.selection;
    if (sel && !sel.isEmpty) {
      const rawText = editor.document.getText(sel);
      selection = {
        startLine: sel.start.line + 1,
        endLine: sel.end.line + 1,
        text:
          rawText.length > MAX_SELECTION_CHARS
            ? `${rawText.slice(0, MAX_SELECTION_CHARS)}\n…[truncated]`
            : rawText,
      };
    }
  }

  const openFiles = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (input && typeof input === "object") {
        if ("uri" in input && input.uri?.scheme === "file") {
          openFiles.push(input.uri.fsPath);
        } else if ("modified" in input && input.modified?.scheme === "file") {
          openFiles.push(input.modified.fsPath);
        }
      }
    }
  }

  return {
    workspacePath,
    activeFile,
    relativePath,
    languageId,
    selection,
    openFiles: [...new Set(openFiles)].slice(0, 30),
    updatedAt: new Date().toISOString(),
  };
}

function sendJson(obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function scheduleContextPush() {
  if (contextTimer) clearTimeout(contextTimer);
  contextTimer = setTimeout(() => {
    contextTimer = null;
    sendJson({ type: "context", context: buildEditorContext() });
  }, DEBOUNCE_MS);
}

function severityLabel(severity) {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "info";
    default:
      return "hint";
  }
}

function resolveFileUri(filePath) {
  if (path.isAbsolute(filePath)) return vscode.Uri.file(filePath);
  const wsPath = currentWorkspacePath();
  return vscode.Uri.file(wsPath ? path.join(wsPath, filePath) : filePath);
}

async function handleCommand(command, params) {
  switch (command) {
    case "ide.openFile": {
      const uri = resolveFileUri(String(params.path));
      const doc = await vscode.workspace.openTextDocument(uri);
      let range = null;
      if (typeof params.line === "number" && params.line >= 1) {
        const maxLine = Math.max(0, doc.lineCount - 1);
        const startLine = Math.min(maxLine, Math.max(0, Math.floor(params.line) - 1));
        const endLine =
          typeof params.endLine === "number" && params.endLine >= params.line
            ? Math.min(maxLine, Math.max(startLine, Math.floor(params.endLine) - 1))
            : startLine;
        range = new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length);
      }
      const editor = await vscode.window.showTextDocument(doc, {
        preview: false,
        preserveFocus: Boolean(params.preserveFocus),
        ...(range ? { selection: range } : {}),
      });
      if (range) {
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
        flashRevealedRange(editor, range);
      }
      return { opened: uri.fsPath };
    }

    case "ide.openDiff": {
      const leftUri = resolveFileUri(String(params.leftPath));
      const rightUri = resolveFileUri(String(params.rightPath));
      const title =
        typeof params.title === "string" && params.title.length > 0
          ? params.title
          : `${path.basename(leftUri.fsPath)} ↔ ${path.basename(rightUri.fsPath)}`;
      await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, title);
      return { openedDiff: title };
    }

    case "ide.runTerminal": {
      const name = typeof params.name === "string" && params.name.length > 0 ? params.name : "T3 Code";
      const cwd = typeof params.cwd === "string" && params.cwd.length > 0 ? params.cwd : undefined;
      const terminalKey = `${name}::${cwd ?? ""}`;
      let terminal = namedTerminals.get(terminalKey);
      if (!terminal || terminal.exitStatus !== undefined) {
        terminal = vscode.window.createTerminal({
          name,
          cwd,
        });
        namedTerminals.set(terminalKey, terminal);
      }
      terminal.show(true);
      terminal.sendText(String(params.command), true);
      return { terminal: name, sent: String(params.command) };
    }

    case "ide.startDebug": {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (Array.isArray(params.breakpoints) && params.breakpoints.length > 0) {
        const bps = params.breakpoints
          .filter((bp) => bp && typeof bp.file === "string" && typeof bp.line === "number")
          .map(
            (bp) =>
              new vscode.SourceBreakpoint(
                new vscode.Location(resolveFileUri(bp.file), new vscode.Position(Math.max(0, bp.line - 1), 0)),
                true,
                typeof bp.condition === "string" ? bp.condition : undefined,
              ),
          );
        if (bps.length > 0) vscode.debug.addBreakpoints(bps);
      }
      const config =
        typeof params.configName === "string" && params.configName.length > 0
          ? params.configName
          : {
              type: typeof params.type === "string" ? params.type : "node",
              request: "launch",
              name: typeof params.name === "string" ? params.name : "T3 Code Debug",
              program: typeof params.program === "string" ? resolveFileUri(params.program).fsPath : undefined,
              args: Array.isArray(params.args) ? params.args.map(String) : undefined,
              console: "integratedTerminal",
            };
      const started = await vscode.debug.startDebugging(folder, config);
      return { started };
    }

    case "ide.diagnostics": {
      const targetUri =
        typeof params.path === "string" && params.path.length > 0 ? resolveFileUri(params.path) : null;
      const entries = targetUri
        ? [[targetUri, vscode.languages.getDiagnostics(targetUri)]]
        : vscode.languages.getDiagnostics();
      const diagnostics = [];
      for (const [uri, list] of entries) {
        if (uri.scheme !== "file") continue;
        for (const item of list) {
          diagnostics.push({
            file: uri.fsPath,
            line: item.range.start.line + 1,
            character: item.range.start.character + 1,
            severity: severityLabel(item.severity),
            message: item.message,
            ...(item.source ? { source: item.source } : {}),
          });
          if (diagnostics.length >= 200) break;
        }
        if (diagnostics.length >= 200) break;
      }
      return { diagnostics };
    }

    case "ide.symbolLocations": {
      const uri = resolveFileUri(String(params.path));
      const pos = new vscode.Position(
        Math.max(0, Math.floor(Number(params.line) || 1) - 1),
        Math.max(0, Math.floor(Number(params.character) || 1) - 1),
      );
      const providerCmd =
        params.kind === "references"
          ? "vscode.executeReferenceProvider"
          : "vscode.executeDefinitionProvider";
      const rawLocations = (await vscode.commands.executeCommand(providerCmd, uri, pos)) || [];
      const locations = [];
      for (const loc of Array.isArray(rawLocations) ? rawLocations : [rawLocations]) {
        const targetUri = loc?.targetUri ?? loc?.uri;
        const targetRange = loc?.targetSelectionRange ?? loc?.targetRange ?? loc?.range;
        if (!targetUri || targetUri.scheme !== "file" || !targetRange) continue;
        locations.push({
          file: targetUri.fsPath,
          line: targetRange.start.line + 1,
          character: targetRange.start.character + 1,
        });
        if (locations.length >= 100) break;
      }
      return { locations };
    }

    default:
      throw new Error(`Unknown IDE command: ${command}`);
  }
}

function connect(bridgeUrl, bridgeToken) {
  if (disposed) return;
  const fullUrl = new URL(bridgeUrl);
  fullUrl.searchParams.set("token", bridgeToken);
  const WebSocketCtor = globalThis.WebSocket;
  if (typeof WebSocketCtor !== "function") return;

  const socket = new WebSocketCtor(fullUrl.toString());
  ws = socket;

  socket.addEventListener("open", () => {
    reconnectDelayMs = 500;
    sendJson({ type: "hello", workspacePath: currentWorkspacePath() });
    sendJson({ type: "context", context: buildEditorContext() });
  });

  socket.addEventListener("message", async (event) => {
    let msg;
    try {
      let raw = event.data;
      if (typeof raw !== "string") {
        if (raw && typeof raw.text === "function") {
          raw = await raw.text();
        } else if (raw instanceof ArrayBuffer) {
          raw = new TextDecoder().decode(new Uint8Array(raw));
        } else if (ArrayBuffer.isView(raw)) {
          raw = new TextDecoder().decode(raw);
        } else {
          raw = String(raw);
        }
      }
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || msg.type !== "command" || typeof msg.requestId !== "string") return;
    try {
      const result = await handleCommand(msg.command, msg.params || {});
      sendJson({ type: "response", requestId: msg.requestId, ok: true, result });
    } catch (error) {
      sendJson({
        type: "response",
        requestId: msg.requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  const scheduleReconnect = () => {
    if (ws === socket) ws = null;
    if (disposed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10_000);
      connect(bridgeUrl, bridgeToken);
    }, reconnectDelayMs);
  };

  socket.addEventListener("close", scheduleReconnect);
  socket.addEventListener("error", scheduleReconnect);
}

function hideBuiltInAgentSidebar() {
  // Keep VS Code's built-in Chat/Agent secondary sidebar closed since T3 Code provides the side chat.
  const close = () => {
    Promise.resolve(vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar")).catch(
      () => undefined,
    );
  };
  close();
  setTimeout(close, 800);
}

function readBridgeConfig() {
  const configPath = process.env.T3CODE_IDE_BRIDGE_CONFIG;
  if (configPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed.url === "string" && typeof parsed.token === "string") {
        return { bridgeUrl: parsed.url, bridgeToken: parsed.token };
      }
    } catch {
      // Fall through to env fallback below.
    }
  }
  const bridgeUrl = process.env.T3CODE_IDE_BRIDGE_URL;
  const bridgeToken = process.env.T3CODE_IDE_BRIDGE_TOKEN;
  if (bridgeUrl && bridgeToken) {
    return { bridgeUrl, bridgeToken };
  }
  return null;
}

function activate(context) {
  const cfg = readBridgeConfig();
  if (!cfg) return;
  const { bridgeUrl, bridgeToken } = cfg;

  disposed = false;
  hideBuiltInAgentSidebar();
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(scheduleContextPush),
    vscode.window.onDidChangeTextEditorSelection(scheduleContextPush),
    vscode.window.tabGroups.onDidChangeTabs(scheduleContextPush),
    vscode.window.onDidCloseTerminal((term) => {
      for (const [key, value] of namedTerminals) {
        if (value === term) namedTerminals.delete(key);
      }
    }),
  );

  connect(bridgeUrl, bridgeToken);
}

function deactivate() {
  disposed = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (contextTimer) clearTimeout(contextTimer);
  if (revealHighlightTimer) {
    clearTimeout(revealHighlightTimer);
    revealHighlightTimer = null;
  }
  if (revealHighlightDecoration) {
    revealHighlightDecoration.dispose();
    revealHighlightDecoration = null;
  }
  if (ws) {
    try {
      ws.close();
    } catch {}
    ws = null;
  }
}

module.exports = { activate, deactivate };
