import type { IdeEditorContext } from "@t3tools/contracts/embeddedIde";

/**
 * Formats the live embedded IDE active file and optional selected lines into a compact context
 * header attached to outgoing chat messages, matching Claude Code's `<ide_opened_file>` /
 * `<ide_selection>` conventions so any model understands what the user is looking at.
 */
export function formatIdeContextBlock(context: IdeEditorContext | null): string | null {
  if (!context || !context.activeFile) return null;
  const parts: string[] = [
    `<ide_opened_file>The user currently has ${context.activeFile} open in the embedded IDE. This may or may not be relevant to the current task.</ide_opened_file>`,
  ];
  if (context.selection && context.selection.text.trim().length > 0) {
    const rangeLabel =
      context.selection.startLine === context.selection.endLine
        ? `line ${context.selection.startLine}`
        : `lines ${context.selection.startLine} to ${context.selection.endLine}`;
    parts.push(
      `<ide_selection>The user selected ${rangeLabel} from ${context.activeFile}:\n${context.selection.text}\n</ide_selection>`,
    );
  }
  return parts.join("\n");
}

export function prependIdeContextToPrompt(text: string, context: IdeEditorContext | null): string {
  if (text.includes("<ide_opened_file>") || text.includes("<ide_selection>")) {
    return text;
  }
  const block = formatIdeContextBlock(context);
  if (!block) return text;
  return text.trim().length > 0 ? `${block}\n\n${text}` : block;
}

export interface ExtractedIdeContext {
  readonly filePath: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly selectedText: string | null;
}

export interface SplitIdePromptResult {
  readonly ideContext: ExtractedIdeContext | null;
  readonly text: string;
}

const LEADING_OPENED_FILE_PATTERN =
  /^\s*<ide_opened_file>The user currently has (.+?) open in the embedded IDE\.[^<]*<\/ide_opened_file>\s*/u;

const LEADING_SELECTION_PATTERN =
  /^\s*<ide_selection>The user selected (?:line (\d+)|lines (\d+) to (\d+)) from ([^\n:]+):\n([\s\S]*?)\n<\/ide_selection>(?:\s*)/u;

/**
 * Extracts leading `<ide_opened_file>` / `<ide_selection>` metadata tags injected by
 * `prependIdeContextToPrompt` so the chat timeline can render a compact Copilot-Chat-style
 * clickable chip instead of displaying raw XML and code blobs in the user's message bubble.
 */
export function extractIdeContextFromPrompt(text: string): SplitIdePromptResult {
  let rest = text;
  let openedFile: string | null = null;
  let selectedFile: string | null = null;
  let startLine: number | null = null;
  let endLine: number | null = null;
  let selectedText: string | null = null;

  const openedMatch = LEADING_OPENED_FILE_PATTERN.exec(rest);
  if (openedMatch) {
    openedFile = openedMatch[1]?.trim() || null;
    rest = rest.slice(openedMatch[0].length);
  }

  const selectionMatch = LEADING_SELECTION_PATTERN.exec(rest);
  if (selectionMatch) {
    const singleLine = selectionMatch[1] ? Number.parseInt(selectionMatch[1], 10) : null;
    const rangeStart = selectionMatch[2] ? Number.parseInt(selectionMatch[2], 10) : null;
    const rangeEnd = selectionMatch[3] ? Number.parseInt(selectionMatch[3], 10) : null;
    selectedFile = selectionMatch[4]?.trim() || null;
    selectedText = selectionMatch[5] ?? null;
    if (singleLine !== null && Number.isFinite(singleLine)) {
      startLine = singleLine;
      endLine = singleLine;
    } else if (
      rangeStart !== null &&
      rangeEnd !== null &&
      Number.isFinite(rangeStart) &&
      Number.isFinite(rangeEnd)
    ) {
      startLine = rangeStart;
      endLine = rangeEnd;
    }
    rest = rest.slice(selectionMatch[0].length);
  }

  const filePath = selectedFile ?? openedFile;
  if (!filePath) {
    return { ideContext: null, text };
  }

  return {
    ideContext: {
      filePath,
      startLine,
      endLine,
      selectedText,
    },
    text: rest,
  };
}
