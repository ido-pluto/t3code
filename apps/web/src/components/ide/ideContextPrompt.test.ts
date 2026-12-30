import { describe, expect, it } from "vite-plus/test";

import { formatIdeContextBlock, prependIdeContextToPrompt } from "./ideContextPrompt";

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
});
