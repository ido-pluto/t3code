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
