import {
  detectPastedCodeLanguage,
  wrapCodeAsMarkdownFence,
} from "@t3tools/client-runtime/composer-editor/smart-code-paste";
import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
  decodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
  threadLinkContextReferences,
} from "@t3tools/shared/composerContextReferences";

import { restorePastedMarkdownLinks } from "@t3tools/shared/markdownClipboard";
import { readThreadShell } from "~/state/entities";

const threadTitle = (ref: ScopedThreadRef) => readThreadShell(ref)?.title;

// Matches ProseMirror's default clipboard parser, which a custom handlePaste bypasses. A leading
// BOM is not content, and kept it would stop a first-line fence from opening a code block.
export function readPastedPlainText(clipboardData: Pick<DataTransfer, "getData">): string {
  return clipboardData
    .getData("text/plain")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
}

export function readPastedComposerClipboard(
  clipboardData: Pick<DataTransfer, "getData">,
  plainTextOnly = false,
) {
  const plain = readPastedPlainText(clipboardData);
  if (plainTextOnly || !plain) {
    return {
      text: plain,
      plainText: plain,
      context: null,
      hasCopiedContext: false,
      plainTextOnly,
      html: "",
      vscodeEditorData: "",
    };
  }
  const html = clipboardData.getData("text/html");
  const vscodeEditorData = clipboardData.getData("vscode-editor-data");
  const text = restorePastedMarkdownLinks(plain, html);
  const copied =
    decodeComposerContextFragment(clipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME)) ??
    decodeComposerContextClipboardHtml(html);
  const threads = threadLinkContextReferences(text, copied?.records ?? [], threadTitle);
  const source =
    copied?.source ??
    (threads.records[0] ? { environmentId: threads.records[0].environmentId } : null);
  if (source === null) {
    return {
      text,
      plainText: plain,
      context: null,
      hasCopiedContext: false,
      plainTextOnly: false,
      html,
      vscodeEditorData,
    };
  }
  const pastedIds = new Set<string>(
    collectComposerContextReferences(threads.text).map((occurrence) => occurrence.contextId),
  );
  const records = new Map<string, ComposerContextRecord>();
  for (const record of [...(copied?.records ?? []), ...threads.records]) {
    if (
      record.kind === "preview-annotation" &&
      !("payload" in record) &&
      pastedIds.has(record.contextId) &&
      record.screenshotContextId
    ) {
      pastedIds.add(record.screenshotContextId);
    }
    records.set(record.contextId, record);
  }
  const context: ComposerContextClipboardFragment = {
    version: 1,
    source,
    records: [...records.values()].filter((record) => pastedIds.has(record.contextId)),
  };
  const hasCopiedContext =
    copied?.records.some((record) => pastedIds.has(record.contextId)) ?? false;
  return {
    text,
    plainText: plain,
    context,
    hasCopiedContext,
    plainTextOnly: false,
    html,
    vscodeEditorData,
  };
}

export type PastedComposerClipboard = ReturnType<typeof readPastedComposerClipboard>;

export function maybeWrapPastedCodeBlock(
  paste: PastedComposerClipboard,
  text: string,
  options?: {
    readonly allowSingleLine?: boolean | undefined;
    readonly prependNewline?: boolean | undefined;
    readonly appendNewline?: boolean | undefined;
  },
): string {
  if (paste.plainTextOnly || paste.hasCopiedContext || (paste.context?.records.length ?? 0) > 0) {
    return text;
  }
  // Detect and fence the un-linkified plain text so HTML link restoration never corrupts code.
  const source = paste.plainText || text;
  const detectedLanguage = detectPastedCodeLanguage({
    text: source,
    html: paste.html,
    vscodeEditorData: paste.vscodeEditorData,
    allowSingleLine: options?.allowSingleLine,
  });
  if (!detectedLanguage) return text;
  return wrapCodeAsMarkdownFence(source, detectedLanguage, {
    prependNewline: options?.prependNewline,
    appendNewline: options?.appendNewline,
  });
}

/**
 * Wraps detected pasted code for raw-markdown insertion (used when pasting outside Tiptap's
 * focused paste handler, e.g. global unfocused paste). Skips wrapping inside existing code blocks.
 */
export function wrapPastedCodeAtPromptOffset(
  paste: PastedComposerClipboard,
  text: string,
  options: {
    readonly prompt: string;
    readonly cursor: number;
    readonly continuesOnNewLineBase: boolean;
  },
): string {
  const { prompt, cursor, continuesOnNewLineBase } = options;
  const insideCodeBlock = composerCodeBlockRanges(prompt).some(
    (range) => cursor > range.start && cursor < range.end,
  );
  if (insideCodeBlock) return text;

  const lastNewline = cursor === 0 ? -1 : prompt.lastIndexOf("\n", cursor - 1);
  const nextNewline = prompt.indexOf("\n", cursor);
  const lineBefore = prompt.slice(lastNewline + 1, cursor);
  const lineAfter = prompt.slice(cursor, nextNewline === -1 ? prompt.length : nextNewline);
  const startsWithNewline = /^\r?\n/.test(text);
  const startsFreshLine =
    lineBefore.trim().length === 0 || continuesOnNewLineBase || startsWithNewline;
  const alreadyContinuesOnNewLine = continuesOnNewLineBase && !startsWithNewline;

  return maybeWrapPastedCodeBlock(paste, text, {
    allowSingleLine: startsFreshLine && lineAfter.trim().length === 0,
    prependNewline: !alreadyContinuesOnNewLine && !startsWithNewline && lineBefore.length > 0,
    appendNewline: lineAfter.length > 0,
  });
}

export function importPastedComposerText(
  { text: pastedText, context: fragment }: PastedComposerClipboard,
  importContextFragment?: (
    fragment: ComposerContextClipboardFragment,
  ) => ReadonlyMap<string, string>,
): string {
  const rewrittenIds =
    fragment && fragment.records.length > 0 ? importContextFragment?.(fragment) : null;
  if (!rewrittenIds || rewrittenIds.size === 0) return pastedText;
  const nextId = (contextId: string) => {
    const id = rewrittenIds.get(contextId);
    return id ? ComposerContextId.make(id) : undefined;
  };
  const text = replaceComposerContextReferences(pastedText, (occurrence) => {
    const contextId = nextId(occurrence.contextId);
    return contextId
      ? formatComposerContextReference({
          ...occurrence,
          contextId,
          kind: occurrence.kind === "element" ? "preview-annotation" : occurrence.kind,
        })
      : occurrence.source;
  });
  // A thread the import refused, on a machine this agent cannot read, stays the link it was.
  return threadLinkContextReferences(text, fragment?.records ?? [], threadTitle, (record) =>
    nextId(record.contextId),
  ).text;
}
