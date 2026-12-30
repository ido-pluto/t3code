import { describe, expect, it } from "vite-plus/test";

import {
  detectPastedCodeLanguage,
  extractLanguageFromHtmlCodeBlock,
  extractLanguageFromVsCodeEditorData,
  normalizeDetectedCodeLanguage,
  wrapCodeAsMarkdownFence,
} from "./smartCodePaste.ts";

describe("smartCodePaste", () => {
  describe("normalizeDetectedCodeLanguage", () => {
    it("maps VS Code and Markdown aliases to canonical language ids", () => {
      expect(normalizeDetectedCodeLanguage("typescriptreact")).toBe("tsx");
      expect(normalizeDetectedCodeLanguage("javascriptreact")).toBe("jsx");
      expect(normalizeDetectedCodeLanguage("shellscript")).toBe("bash");
      expect(normalizeDetectedCodeLanguage("language-py")).toBe("python");
      expect(normalizeDetectedCodeLanguage("yml")).toBe("yaml");
      expect(normalizeDetectedCodeLanguage("jsonc")).toBe("json");
      expect(normalizeDetectedCodeLanguage("plaintext")).toBeNull();
      expect(normalizeDetectedCodeLanguage("markdown")).toBeNull();
    });
  });

  describe("Tier 1 clipboard metadata", () => {
    it("extracts exact language from vscode-editor-data", () => {
      const lang = extractLanguageFromVsCodeEditorData(
        JSON.stringify({ version: 1, mode: "typescriptreact" }),
      );
      expect(lang).toBe("tsx");
    });

    it("extracts exact language from HTML <pre><code> blocks and skips mixed prose HTML", () => {
      expect(
        extractLanguageFromHtmlCodeBlock(
          '<pre><code class="language-rust">fn main() {}</code></pre>',
        ),
      ).toBe("rust");
      expect(
        extractLanguageFromHtmlCodeBlock(
          '<div class="highlight-source-python"><pre>x = 1</pre></div>',
        ),
      ).toBe("python");
      expect(
        extractLanguageFromHtmlCodeBlock('<pre><code class="language-c++">int x = 1;</code></pre>'),
      ).toBe("cpp");
      expect(
        extractLanguageFromHtmlCodeBlock('<pre><code class="language-c#">var x = 1;</code></pre>'),
      ).toBe("csharp");
      expect(
        extractLanguageFromHtmlCodeBlock(
          '<p>See the docs:</p><pre><code class="language-ts">const x = 1;</code></pre>',
        ),
      ).toBeNull();
    });

    it("respects explicit prose/log/markdown vscode-editor-data modes without falling through", () => {
      expect(
        detectPastedCodeLanguage({
          text: "SELECT id FROM users\nERROR: timeout",
          vscodeEditorData: JSON.stringify({ mode: "log" }),
        }),
      ).toBeNull();
      expect(
        detectPastedCodeLanguage({
          text: "const x = 1;\nexport const y = 2;",
          vscodeEditorData: JSON.stringify({ mode: "markdown" }),
        }),
      ).toBeNull();
    });

    it("wraps multi-line SQL with SQL metadata and skips multi-line Hebrew prose with TS metadata", () => {
      expect(
        detectPastedCodeLanguage({
          text: "SELECT id\nFROM users",
          vscodeEditorData: JSON.stringify({ mode: "sql" }),
        }),
      ).toBe("sql");
      expect(
        detectPastedCodeLanguage({
          text: "היי, תבדוק בבקשה (במסך ההגדרות) למה זה קורה.\nזה קורה רק אחרי רענון.",
          vscodeEditorData: JSON.stringify({ mode: "typescript" }),
        }),
      ).toBeNull();
    });

    it("does NOT wrap a single copied identifier even when vscode-editor-data is present", () => {
      expect(
        detectPastedCodeLanguage({
          text: "userAccountId",
          vscodeEditorData: JSON.stringify({ mode: "typescript" }),
        }),
      ).toBeNull();
    });

    it("wraps multi-line code copied from VS Code using its exact mode", () => {
      expect(
        detectPastedCodeLanguage({
          text: "const count = items.length;\nreturn count > 0;",
          vscodeEditorData: JSON.stringify({ mode: "typescript" }),
        }),
      ).toBe("typescript");
    });
  });

  describe("Tier 2 heuristic language detection", () => {
    it("detects TypeScript generics without misclassifying as TSX, and detects TSX", () => {
      expect(
        detectPastedCodeLanguage({
          text: `export interface Box<T> {\n  readonly value: T;\n}`,
        }),
      ).toBe("typescript");

      expect(
        detectPastedCodeLanguage({
          text: `export function Badge({ label }: { readonly label: string }) {\n  return <span className="pill">{label}</span>;\n}`,
        }),
      ).toBe("tsx");
    });

    it("detects Python, Rust, Go, SQL, Bash, JSON, Diff, Dockerfile, HTML, YAML", () => {
      expect(
        detectPastedCodeLanguage({
          text: `def greet(name: str) -> str:\n    return f"Hello {name}"`,
        }),
      ).toBe("python");

      expect(
        detectPastedCodeLanguage({
          text: `pub fn add(a: i32, b: i32) -> i32 {\n    let mut sum = a;\n    sum += b;\n    sum\n}`,
        }),
      ).toBe("rust");

      expect(
        detectPastedCodeLanguage({
          text: `package main\n\nfunc main() {\n\tfmt.Println("hi")\n}`,
        }),
      ).toBe("go");

      expect(
        detectPastedCodeLanguage({
          text: `SELECT id, email\nFROM users\nWHERE active = true;`,
        }),
      ).toBe("sql");

      expect(
        detectPastedCodeLanguage({
          text: `#!/usr/bin/env bash\nset -euo pipefail\necho "done"`,
        }),
      ).toBe("bash");

      expect(
        detectPastedCodeLanguage({
          text: `{\n  "name": "t3code",\n  "private": true\n}`,
        }),
      ).toBe("json");

      expect(
        detectPastedCodeLanguage({
          text: `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new`,
        }),
      ).toBe("diff");

      expect(
        detectPastedCodeLanguage({
          text: `FROM node:24-slim\nWORKDIR /app\nCOPY . .\nRUN pnpm install`,
        }),
      ).toBe("dockerfile");

      expect(
        detectPastedCodeLanguage({
          text: `<div class="card">\n  <h2>Title</h2>\n</div>`,
        }),
      ).toBe("html");

      expect(
        detectPastedCodeLanguage({
          text: `name: CI\non:\n  push:\n    branches:\n      - main`,
        }),
      ).toBe("yaml");
    });

    it("never misclassifies Hebrew/English prose, bullet lists, URLs, paths, or already-fenced code", () => {
      expect(
        detectPastedCodeLanguage({
          text: "היי, תבדוק בבקשה למה הכפתור לא עובד במסך ההגדרות.\nזה קורה רק כשעוברים בין טאבים.",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "Please check why the login flow fails.\nNote: this happens after refresh.",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "- First task to check\n- Second task to review\n- Third item",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "https://github.com/pingdotgg/t3code/pull/123",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "/Users/ido/Documents/code/t3code/apps/web/src/App.tsx",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "```ts\nconst x = 1;\n```",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "Select an option from the list.",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "Create table of contents for the README\nwith links",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "Delete from cache when the user logs out\nand notify clients.",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "# Plan\n\n1. Add `readonly` to the type\n2. Make sure `x: string` is right",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "Expected: 200\nActual: 500\nEndpoint: /api/users\nNotes:",
        }),
      ).toBeNull();

      expect(
        detectPastedCodeLanguage({
          text: "תסתכל על הקוד הזה:\n```ts\nconst x = 1;\n```",
        }),
      ).toBeNull();
    });

    it("handles YAML comments, Git diffs with comments, TS functions with const/return, HTML envelopes, and CRLF", () => {
      // YAML with leading comment and list items must not be misclassified as Markdown prose
      expect(
        detectPastedCodeLanguage({
          text: "# CI workflow\nname: CI\non:\n  push:\n    branches:\n      - main",
        }),
      ).toBe("yaml");

      // Git diff touching a comment line must still be detected as diff
      expect(
        detectPastedCodeLanguage({
          text: "@@ -1,3 +1,3 @@\n # Header comment\n-old_value = 1\n+new_value = 2",
        }),
      ).toBe("diff");

      // Canonical TS function with JS statements (const + return) must promote to typescript
      expect(
        detectPastedCodeLanguage({
          text: "export function add(a: number, b: number): number {\n  const sum = a + b;\n  return sum;\n}",
        }),
      ).toBe("typescript");

      // Single-line English sentences copied from VS Code comments must stay prose
      const vsTs = JSON.stringify({ mode: "typescript" });
      expect(
        detectPastedCodeLanguage({ text: "let me check this", vscodeEditorData: vsTs }),
      ).toBeNull();
      expect(
        detectPastedCodeLanguage({ text: "type your password here", vscodeEditorData: vsTs }),
      ).toBeNull();
      expect(
        detectPastedCodeLanguage({ text: "use the fallback value", vscodeEditorData: vsTs }),
      ).toBeNull();
      expect(
        detectPastedCodeLanguage({ text: "package is ready to ship", vscodeEditorData: vsTs }),
      ).toBeNull();

      // HTML clipboard envelopes with <head><title> and <svg><title>Copy</title></svg> still work
      expect(
        detectPastedCodeLanguage({
          text: "const x = 1;\nconst y = 2;",
          html: '<html><head><title>Docs</title></head><body><button><svg><title>Copy</title></svg></button><pre><code class="language-ts">const x = 1;\nconst y = 2;</code></pre>&apos;&mdash;</body></html>',
        }),
      ).toBe("typescript");

      // CRLF input is normalized at public entrypoints
      expect(
        detectPastedCodeLanguage({
          text: "export function add(a: number, b: number): number {\r\n  return a + b;\r\n}",
        }),
      ).toBe("typescript");
      expect(wrapCodeAsMarkdownFence("const a = 1;\r\nconst b = 2;\r\n", "typescript")).toBe(
        "```typescript\nconst a = 1;\nconst b = 2;\n```\n",
      );
    });

    it("handles 20KB whitespace-heavy and blank-line inputs without backtracking", () => {
      const evilImport = `import ${" ".repeat(18_000)}x`;
      expect(detectPastedCodeLanguage({ text: evilImport })).toBeNull();

      const evilBlankLines = `x${"\n".repeat(19_990)}y`;
      expect(detectPastedCodeLanguage({ text: evilBlankLines })).toBeNull();
    });

    it("respects allowSingleLine=false when pasting mid-sentence", () => {
      expect(
        detectPastedCodeLanguage({
          text: `const x = await fetch("/api/users");`,
          allowSingleLine: false,
        }),
      ).toBeNull();
    });
  });

  describe("wrapCodeAsMarkdownFence", () => {
    it("uses a fence longer than any nested backtick run and preserves trailing newline after closing fence", () => {
      expect(wrapCodeAsMarkdownFence("const a = 1;\n", "typescript")).toBe(
        "```typescript\nconst a = 1;\n```\n",
      );
      expect(wrapCodeAsMarkdownFence("\n\nconst a = 1;\n\n", "typescript")).toBe(
        "```typescript\nconst a = 1;\n```\n",
      );
      expect(wrapCodeAsMarkdownFence("const a = 1;", "typescript")).toBe(
        "```typescript\nconst a = 1;\n```",
      );
      expect(wrapCodeAsMarkdownFence("const s = ```inner```;", "typescript")).toBe(
        "````typescript\nconst s = ```inner```;\n````",
      );
    });

    it("supports prepending a newline when pasting after text on the same line", () => {
      expect(
        wrapCodeAsMarkdownFence("const x = 1;\nconst y = 2;", "typescript", {
          prependNewline: true,
        }),
      ).toBe("\n```typescript\nconst x = 1;\nconst y = 2;\n```");
    });

    it("dedents code copied from inside a nested block while preserving relative indentation", () => {
      // Full-line selection with 8-space base indent
      expect(
        wrapCodeAsMarkdownFence(
          "        if (ok) {\n          return value;\n        }",
          "typescript",
        ),
      ).toBe("```typescript\nif (ok) {\n  return value;\n}\n```");

      // Partial first-line selection (line 1 starts at column 0, body & closing brace indented)
      expect(
        wrapCodeAsMarkdownFence("if (ok) {\n          return value;\n        }", "typescript"),
      ).toBe("```typescript\nif (ok) {\n  return value;\n}\n```");

      // Partial first-line selection of consecutive statements
      expect(
        wrapCodeAsMarkdownFence(
          "const a = 1;\n      const b = 2;\n      return a + b;",
          "typescript",
        ),
      ).toBe("```typescript\nconst a = 1;\nconst b = 2;\nreturn a + b;\n```");

      // Must NOT dedent normal Python block body when first line opens a block with no closing token
      expect(
        wrapCodeAsMarkdownFence("def greet(name: str) -> str:\n    return f'hi {name}'", "python"),
      ).toBe("```python\ndef greet(name: str) -> str:\n    return f'hi {name}'\n```");

      // Must NOT alter leading space context markers in unified diffs
      expect(
        wrapCodeAsMarkdownFence("  const keep = 1;\n -const old = 2;\n +const next = 3;", "diff"),
      ).toBe("```diff\n  const keep = 1;\n -const old = 2;\n +const next = 3;\n```");
    });
  });
});
