import { DETECTABLE_CODE_LANGUAGES } from "@t3tools/client-runtime/composer-editor/smart-code-paste";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { CODE_BLOCK_LANGUAGES } from "~/composer-code-languages";

import {
  importPastedComposerText,
  maybeWrapPastedCodeBlock,
  readPastedComposerClipboard,
  wrapPastedCodeAtPromptOffset,
} from "./composerInlineTokenPaste";

const thread = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};
const clipboard = (data: Record<string, string>) =>
  readPastedComposerClipboard({ getData: (type) => data[type] ?? "" });
const chip = (title: string) =>
  `[${title}](t3-context://v1/thread/${threadContextRecord(thread, title).contextId})`;

/** Imports every record it is offered, as the composer does for a thread its agent can read. */
const importAll =
  (imported: Array<ComposerContextClipboardFragment>) =>
  (fragment: ComposerContextClipboardFragment) => {
    imported.push(fragment);
    return new Map(fragment.records.map((record) => [record.contextId, record.contextId]));
  };

describe("importPastedComposerText", () => {
  it("pastes a copied thread link back as the chip it was copied from", () => {
    const target = threadChipCopyTarget(thread, "Fix the login flow");
    const imported: Array<ComposerContextClipboardFragment> = [];
    const paste = clipboard({
      "text/plain": `See ${target.value}`,
      [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
    });
    expect(paste.hasCopiedContext).toBe(true);
    const text = importPastedComposerText(paste, importAll(imported));
    expect(text).toBe(`See ${chip("Fix the login flow")}`);
    expect(imported.map((fragment) => fragment.records)).toEqual([target.fragment!.records]);
  });

  it("only keeps the paste inline when it references the copied thread on its machine", () => {
    const target = threadChipCopyTarget(thread, "Fix the login flow");
    const other = "https://app.t3.codes/threads/env-2/thread-1";
    const paste = (text: string) =>
      clipboard({
        "text/plain": text,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: encodeComposerContextFragment(target.fragment!)!,
      });
    expect(paste(other).hasCopiedContext).toBe(false);
    expect(paste(`${target.value} ${other}`).hasCopiedContext).toBe(true);
    expect(paste(`${other} ${target.value}`).hasCopiedContext).toBe(true);
  });

  it("makes a chip of a v2 link pasted without T3's clipboard format", () => {
    const text = importPastedComposerText(
      clipboard({ "text/plain": "[Login](t3-thread://v2/env-1/thread-1)" }),
      importAll([]),
    );
    expect(text).toBe(chip("Login"));
    const withBrackets = clipboard({
      "text/plain": String.raw`[Fix \[login\]](https://app.t3.codes/threads/env-1/thread-1)`,
    });
    expect(importPastedComposerText(withBrackets, importAll([]))).toBe(chip("Fix login"));
  });

  it("imports CRLF and CR clipboard text with LF line breaks", () => {
    expect(
      importPastedComposerText(clipboard({ "text/plain": "x\r\n\r\ny\rz" }), () => new Map()),
    ).toBe("x\n\ny\nz");
  });

  it("wraps pasted code with detected language unless plainTextOnly or copied context is set", () => {
    const snippet = "export function add(a: number, b: number): number {\n  return a + b;\n}";
    const richPaste = clipboard({
      "text/plain": snippet,
      "vscode-editor-data": JSON.stringify({ mode: "typescript" }),
    });
    expect(maybeWrapPastedCodeBlock(richPaste, richPaste.text)).toBe(
      `\`\`\`typescript\n${snippet}\n\`\`\``,
    );

    const plainPaste = readPastedComposerClipboard(
      {
        getData: (type) =>
          type === "text/plain"
            ? snippet
            : type === "vscode-editor-data"
              ? JSON.stringify({ mode: "typescript" })
              : "",
      },
      true,
    );
    expect(maybeWrapPastedCodeBlock(plainPaste, plainPaste.text)).toBe(snippet);

    const prosePaste = clipboard({
      "text/plain": "תבדוק בבקשה למה הכפתור לא מגיב.\nזה קורה רק בדף ההגדרות.",
    });
    expect(maybeWrapPastedCodeBlock(prosePaste, prosePaste.text)).toBe(prosePaste.text);

    // Linked identifiers in copied HTML must not be linkified inside the fenced code block.
    const linkedCode = "export function run(): void {\n  Foo();\n}";
    const linkedCodePaste = {
      text: "export function run(): void {\n  [Foo](https://example.com/foo)();\n}",
      plainText: linkedCode,
      context: null,
      hasCopiedContext: false,
      plainTextOnly: false,
      html: "",
      vscodeEditorData: "",
    };
    expect(maybeWrapPastedCodeBlock(linkedCodePaste, linkedCodePaste.text)).toBe(
      `\`\`\`typescript\n${linkedCode}\n\`\`\``,
    );
  });

  it("handles raw-markdown prompt offset wrapping safely (inside code blocks, leading newline, mid-line)", () => {
    const singleLineTs = clipboard({
      "text/plain": "\nexport const count: number = 1;",
      "vscode-editor-data": JSON.stringify({ mode: "typescript" }),
    });
    const closedBlockPrompt = "```ts\nconst a = 1;\n```";
    expect(
      wrapPastedCodeAtPromptOffset(singleLineTs, singleLineTs.text, {
        prompt: closedBlockPrompt,
        cursor: closedBlockPrompt.length,
        continuesOnNewLineBase: true,
      }),
    ).toBe("```typescript\nexport const count: number = 1;\n```");

    // Never double-wrap when cursor is inside an existing code block
    const multiLineTs = clipboard({
      "text/plain": "const x = 1;\nconst y = 2;",
      "vscode-editor-data": JSON.stringify({ mode: "typescript" }),
    });
    const openBlockPrompt = "```ts\nconst existing = 0;\n```";
    expect(
      wrapPastedCodeAtPromptOffset(multiLineTs, multiLineTs.text, {
        prompt: openBlockPrompt,
        cursor: 10,
        continuesOnNewLineBase: false,
      }),
    ).toBe(multiLineTs.text);

    // Mid-line cursor appends a trailing newline so trailing text doesn't glue onto closing fence
    expect(
      wrapPastedCodeAtPromptOffset(multiLineTs, multiLineTs.text, {
        prompt: "hello world",
        cursor: 6,
        continuesOnNewLineBase: false,
      }),
    ).toBe("\n```typescript\nconst x = 1;\nconst y = 2;\n```\n");
  });

  it("keeps DETECTABLE_CODE_LANGUAGES in sync with CODE_BLOCK_LANGUAGES", () => {
    const pickerIds = new Set<string>(CODE_BLOCK_LANGUAGES.map((entry) => entry.id));
    for (const id of DETECTABLE_CODE_LANGUAGES) {
      expect(pickerIds.has(id)).toBe(true);
    }
  });
});
