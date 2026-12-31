import { describe, expect, it } from "vite-plus/test";

import {
  extractIdeContextFromPrompt,
  formatIdeContextBlock,
  prependIdeContextToPrompt,
} from "./ideContextPrompt";

describe("ideContextPrompt", () => {
  it("formats active file and selected line range", () => {
    const block = formatIdeContextBlock({
      workspacePath: "/work/repo",
      activeFile: "/work/repo/src/index.ts",
      relativePath: "src/index.ts",
      languageId: "typescript",
      selection: { startLine: 10, endLine: 14, text: "const x = 1;" },
      openFiles: ["/work/repo/src/index.ts"],
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    expect(block).toContain("<ide_opened_file>");
    expect(block).toContain("/work/repo/src/index.ts");
    expect(block).toContain("lines 10 to 14");
    expect(block).toContain("const x = 1;");
  });

  it("returns original text when no active file or already tagged", () => {
    expect(prependIdeContextToPrompt("hello", null)).toBe("hello");
    const already = "<ide_opened_file>foo</ide_opened_file>\nhello";
    expect(
      prependIdeContextToPrompt(already, {
        workspacePath: "/work/repo",
        activeFile: "/work/repo/src/index.ts",
        relativePath: "src/index.ts",
        languageId: "typescript",
        selection: null,
        openFiles: [],
        updatedAt: "2026-12-30T00:00:00.000Z",
      }),
    ).toBe(already);
  });

  it("extracts leading opened file and multi-line selection back into a compact chip payload", () => {
    const prompt = prependIdeContextToPrompt("תסביר לי את החלק הזה", {
      workspacePath: "/work/repo",
      activeFile: "/work/repo/src/index.ts",
      relativePath: "src/index.ts",
      languageId: "typescript",
      selection: { startLine: 10, endLine: 14, text: "const a = 1;\nconst b = 2;" },
      openFiles: ["/work/repo/src/index.ts"],
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    const extracted = extractIdeContextFromPrompt(prompt);
    expect(extracted).toEqual({
      ideContext: {
        filePath: "/work/repo/src/index.ts",
        startLine: 10,
        endLine: 14,
        selectedText: "const a = 1;\nconst b = 2;",
      },
      text: "תסביר לי את החלק הזה",
    });
  });

  it("extracts single-line selection and file-only context cleanly", () => {
    const singleLinePrompt = prependIdeContextToPrompt("fix this", {
      workspacePath: "/work/repo",
      activeFile: "/work/repo/src/app.tsx",
      relativePath: "src/app.tsx",
      languageId: "typescriptreact",
      selection: { startLine: 42, endLine: 42, text: "return null;" },
      openFiles: [],
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    expect(extractIdeContextFromPrompt(singleLinePrompt)).toEqual({
      ideContext: {
        filePath: "/work/repo/src/app.tsx",
        startLine: 42,
        endLine: 42,
        selectedText: "return null;",
      },
      text: "fix this",
    });

    const fileOnlyPrompt = prependIdeContextToPrompt("review this file", {
      workspacePath: "/work/repo",
      activeFile: "/work/repo/README.md",
      relativePath: "README.md",
      languageId: "markdown",
      selection: null,
      openFiles: [],
      updatedAt: "2026-12-30T00:00:00.000Z",
    });
    expect(extractIdeContextFromPrompt(fileOnlyPrompt)).toEqual({
      ideContext: {
        filePath: "/work/repo/README.md",
        startLine: null,
        endLine: null,
        selectedText: null,
      },
      text: "review this file",
    });
  });

  it("leaves ordinary messages and non-leading tag mentions untouched", () => {
    const msg = "Can we parse `<ide_opened_file>foo</ide_opened_file>` later?";
    expect(extractIdeContextFromPrompt(msg)).toEqual({
      ideContext: null,
      text: msg,
    });
  });
});
