import {
  DETECTABLE_CODE_LANGUAGES,
  IGNORED_PROSE_LANGUAGES,
  LANGUAGE_ALIASES,
  LANGUAGE_RULES,
  SUPPORTED_CODE_LANGUAGES,
  TS_EXCLUSIVE_PATTERNS,
  type DetectedCodeLanguage,
} from "./smartCodePasteRules.ts";

export { DETECTABLE_CODE_LANGUAGES, type DetectedCodeLanguage };

const MAX_SNIPPET_CHARS = 20_000;
const FENCE_LINE_PATTERN = /^[ \t]{0,3}(?:`{3,}|~{3,})/;
const URL_ONLY_PATTERN = /^https?:\/\/\S+$/iu;
const PATH_ONLY_PATTERN = /^(?:\/|~\/|\.\.?\/|[a-zA-Z]:\\)[^\s]*$/u;
const EMAIL_ONLY_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const MARKDOWN_LIST_ONLY_PATTERN = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\S/;
const STRONG_CODE_SYMBOL_PATTERN = /[{}[\];=<>|&$\\`]|=>|::|->|\(\s*\)|\(\s*[\w"'[{]/;

type VsCodeModeResult =
  | { readonly kind: "language"; readonly language: DetectedCodeLanguage }
  | { readonly kind: "ignored-prose" }
  | { readonly kind: "none" };

type NormalizedSnippet = {
  readonly trimmed: string;
  readonly lines: ReadonlyArray<string>;
  readonly nonEmpty: ReadonlyArray<string>;
  readonly isSingleLine: boolean;
};

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function stripOuterBlankLines(text: string): string {
  const lines = text.split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start]?.trim().length ?? 0) === 0) start += 1;
  while (end > start && (lines[end - 1]?.trim().length ?? 0) === 0) end -= 1;
  return lines.slice(start, end).join("\n");
}

function normalizeSnippet(rawText: string): NormalizedSnippet | null {
  if (!rawText || rawText.length > MAX_SNIPPET_CHARS) return null;
  const trimmed = stripOuterBlankLines(normalizeLineEndings(rawText));
  if (trimmed.length === 0) return null;
  const lines = trimmed.split("\n");
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return null;
  return { trimmed, lines, nonEmpty, isSingleLine: lines.length === 1 };
}

function isSimpleNonCodeToken(trimmed: string): boolean {
  return (
    URL_ONLY_PATTERN.test(trimmed) ||
    PATH_ONLY_PATTERN.test(trimmed) ||
    EMAIL_ONLY_PATTERN.test(trimmed)
  );
}

export function normalizeDetectedCodeLanguage(
  raw: string | null | undefined,
): DetectedCodeLanguage | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^language-/u, "")
    .replace(/^lang-/u, "");
  if (IGNORED_PROSE_LANGUAGES.has(cleaned)) return null;
  const mapped =
    (Object.hasOwn(LANGUAGE_ALIASES, cleaned) ? LANGUAGE_ALIASES[cleaned] : undefined) ?? cleaned;
  return SUPPORTED_CODE_LANGUAGES.has(mapped) ? (mapped as DetectedCodeLanguage) : null;
}

function inspectVsCodeEditorData(raw: string | null | undefined): VsCodeModeResult {
  if (!raw || raw.trim().length === 0) return { kind: "none" };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "mode" in parsed &&
      typeof parsed.mode === "string"
    ) {
      const cleaned = parsed.mode.trim().toLowerCase();
      if (IGNORED_PROSE_LANGUAGES.has(cleaned)) {
        return { kind: "ignored-prose" };
      }
      const normalized = normalizeDetectedCodeLanguage(cleaned);
      return normalized ? { kind: "language", language: normalized } : { kind: "none" };
    }
  } catch {
    return { kind: "none" };
  }
  return { kind: "none" };
}

export function extractLanguageFromVsCodeEditorData(
  raw: string | null | undefined,
): DetectedCodeLanguage | null {
  const result = inspectVsCodeEditorData(raw);
  return result.kind === "language" ? result.language : null;
}

/**
 * Only treat HTML `<pre>`/`<code>` language metadata as authoritative when the copied HTML
 * does not contain visible prose text outside the code block(s).
 */
function htmlHasProseOutsideCodeBlocks(html: string): boolean {
  const withoutCode = html
    .replace(/<head\b[\s\S]*?<\/head>/giu, " ")
    .replace(/<title\b[\s\S]*?<\/title>/giu, " ")
    .replace(/<style\b[\s\S]*?<\/style>/giu, " ")
    .replace(/<script\b[\s\S]*?<\/script>/giu, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/giu, " ")
    .replace(/<template\b[\s\S]*?<\/template>/giu, " ")
    .replace(/<svg\b[\s\S]*?<\/svg>/giu, " ")
    .replace(/<pre\b[\s\S]*?<\/pre>/giu, " ")
    .replace(/<code\b[\s\S]*?<\/code>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&(?:#x[\da-f]+|#\d+|[a-z]+);/giu, " ")
    .trim();
  return /\p{L}{3,}/u.test(withoutCode);
}

export function extractLanguageFromHtmlCodeBlock(
  html: string | null | undefined,
): DetectedCodeLanguage | null {
  if (!html || !/<(?:pre|code)\b/iu.test(html)) return null;
  if (htmlHasProseOutsideCodeBlocks(html)) return null;
  const attrPatterns = [
    /<(?:pre|code)\b[^>]*\bclass=["'](?:[^"']*\s)?(?:language|lang)-([a-z0-9_+#-]+)(?=$|[\s"'])/iu,
    /<(?:pre|code)\b[^>]*\bdata-(?:lang|language)=["']([a-z0-9_+#-]+)["']/iu,
    /\bhighlight-source-([a-z0-9_+#-]+)(?=$|[\s"'])/iu,
  ];
  for (const pattern of attrPatterns) {
    const match = pattern.exec(html);
    if (match?.[1]) {
      const normalized = normalizeDetectedCodeLanguage(match[1]);
      if (normalized) return normalized;
    }
  }
  return null;
}

function detectShebangLanguage(firstLine: string): DetectedCodeLanguage | null {
  const match = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/[\w/.-]*\/)?([\w.-]+)/u.exec(
    firstLine.trim(),
  );
  if (!match?.[1]) return null;
  const bin = match[1].toLowerCase();
  if (bin === "bash" || bin === "sh" || bin === "zsh" || bin === "fish") return "bash";
  if (bin.startsWith("python")) return "python";
  if (bin === "node" || bin === "deno" || bin === "bun") return "javascript";
  if (bin === "ruby") return "ruby";
  if (bin === "php") return "php";
  if (bin === "pwsh") return "powershell";
  return null;
}

function detectStructuredJson(trimmed: string): boolean {
  if (!(
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  )) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.length > 0 && (trimmed.includes("\n") || typeof parsed[0] === "object");
    }
    return parsed !== null && typeof parsed === "object" && Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

function detectDiff(lines: ReadonlyArray<string>): boolean {
  if (lines.length < 2) return false;
  if (lines.some((line) => /^diff --git a\/.+ b\/.+/u.test(line))) return true;
  const hasFileHeaders =
    lines.some((line) => /^--- a\//u.test(line)) && lines.some((line) => /^\+\+\+ b\//u.test(line));
  const hasHunk = lines.some((line) => /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u.test(line));
  return hasFileHeaders || hasHunk;
}

function detectDockerfile(nonEmpty: ReadonlyArray<string>): boolean {
  if (nonEmpty.length < 2) return false;
  const hasFrom = nonEmpty.some((line) => /^FROM\s+\S+/u.test(line.trim()));
  if (!hasFrom) return false;
  const instructions = nonEmpty.filter((line) =>
    /^(?:FROM|RUN|COPY|ADD|WORKDIR|ENV|ARG|EXPOSE|CMD|ENTRYPOINT|USER|LABEL|VOLUME)\s+/u.test(
      line.trim(),
    ),
  ).length;
  return instructions >= 2;
}

function detectSql(trimmed: string, lines: ReadonlyArray<string>): boolean {
  const firstNonComment = lines
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("--"));
  if (!firstNonComment) return false;
  // Require uppercase SQL keywords (case-sensitive) so ordinary English prose like
  // "Create table of contents", "Delete from cache", or "With this as (baseline)" never matches.
  if (
    /^(?:INSERT[ \t]+INTO[ \t]+[\w."`[]|CREATE[ \t]+(?:OR[ \t]+REPLACE[ \t]+)?(?:TABLE|INDEX|VIEW|FUNCTION)[ \t]+[\w."`[]|ALTER[ \t]+TABLE[ \t]+[\w."`[]|DROP[ \t]+TABLE[ \t]+|UPDATE[ \t]+[\w."`[]+[ \t]+SET\b|DELETE[ \t]+FROM[ \t]+[\w."`[]|WITH[ \t]+[a-zA-Z_]\w*[ \t]+AS[ \t]*\()/u.test(
      firstNonComment,
    )
  ) {
    return true;
  }
  if (/^SELECT\b/u.test(firstNonComment)) {
    const rest = trimmed.slice(0, 600);
    const fromMatch = /\bFROM\s+([a-zA-Z_"`[][\w."`[\]]*)/u.exec(rest);
    if (!fromMatch?.[1]) return false;
    const target = fromMatch[1].toLowerCase();
    if (target === "the" || target === "a" || target === "an" || target === "this") return false;
    return (
      /\bSELECT\s+(?:DISTINCT\s+)?(?:\*|[a-zA-Z_"`][\w."`]*\s*(?:,|\bAS\b|\bFROM\b)|[a-zA-Z_]+\s*\()/u.test(
        rest,
      ) || /\b(?:WHERE|JOIN|GROUP\s+BY|ORDER\s+BY|LIMIT)\b|;/u.test(rest)
    );
  }
  return false;
}

function detectMarkup(trimmed: string): "html" | "xml" | null {
  if (/^<\?xml\b/iu.test(trimmed) || /^<svg\b[\s\S]*<\/svg>\s*$/iu.test(trimmed)) return "xml";
  if (/^<!DOCTYPE\s+html\b/iu.test(trimmed)) return "html";
  if (
    /^<([a-zA-Z][\w:-]*)(?:\s+[^\s<>][^<>]{0,200})?>[\s\S]*<\/\1>\s*$/u.test(trimmed) &&
    !/\b(?:const|let|function|return|import|export)\b/u.test(trimmed)
  ) {
    const htmlTags =
      /<(?:html|head|body|div|span|section|main|header|footer|nav|button|input|form|table|ul|ol|li|a|p|h[1-6]|script|style)\b/iu;
    return htmlTags.test(trimmed) ? "html" : "xml";
  }
  return null;
}

function detectTomlOrYaml(nonEmpty: ReadonlyArray<string>): "toml" | "yaml" | null {
  if (nonEmpty.length < 3) return null;
  const hasProsePunctuation = nonEmpty.some((line) => /[.!?]\s+\p{L}/u.test(line));
  if (hasProsePunctuation) return null;

  const tomlSection = nonEmpty.some((line) => /^\[[a-zA-Z0-9_.-]+\]\s*$/u.test(line.trim()));
  const tomlPairs = nonEmpty.filter((line) =>
    /^[a-zA-Z0-9_.-]+\s*=\s*(?:"[^"]*"|'[^']*'|true|false|\d+|\[)/u.test(line.trim()),
  ).length;
  if (tomlSection && tomlPairs >= 2) return "toml";

  const yamlLines = nonEmpty.filter((line) => {
    const t = line.trim();
    if (t.startsWith("#") || t === "---") return true;
    if (/^-\s+[a-zA-Z0-9_.-]+\s*:/u.test(t)) return true;
    if (/^-\s+\S+/.test(t) && /^ {2,}/.test(line)) return true;
    return /^[a-zA-Z0-9_.-]+:\s*(?:\S.*)?$/u.test(t);
  }).length;
  const hasYamlIndent = nonEmpty.some((line) => /^ {2,}(?:[a-zA-Z0-9_.-]+:|-\s+\S)/.test(line));
  // Require real nested YAML indentation so flat bug-report fields (`Expected: 200\nActual: 500`)
  // are never wrapped as YAML.
  if (yamlLines === nonEmpty.length && hasYamlIndent) {
    return "yaml";
  }
  return null;
}

function detectStructuralLanguage(snippet: NormalizedSnippet): DetectedCodeLanguage | null {
  const shebang = detectShebangLanguage(snippet.lines[0] ?? "");
  if (shebang) return shebang;
  if (detectStructuredJson(snippet.trimmed)) return "json";
  if (detectDiff(snippet.lines)) return "diff";
  if (detectDockerfile(snippet.nonEmpty)) return "dockerfile";
  if (detectSql(snippet.trimmed, snippet.lines)) return "sql";
  const markup = detectMarkup(snippet.trimmed);
  if (markup) return markup;
  return detectTomlOrYaml(snippet.nonEmpty);
}

/**
 * High-precision single-line gate: requires actual syntactic code punctuation/structure so
 * English sentences copied from comments (e.g. "let me check this", "use the fallback value")
 * are never wrapped as code.
 */
function looksLikeSingleLineCode(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 8 || isSimpleNonCodeToken(trimmed)) return false;
  return (
    /^(?:export[ \t]+)?(?:const|let|var)[ \t]+(?:\{[^}\n]{1,120}\}|\[[^\]\n]{1,120}\]|\w+)[ \t]*(?::[^=\n]{1,120})?=/u.test(
      trimmed,
    ) ||
    /^(?:export[ \t]+)?(?:default[ \t]+)?(?:async[ \t]+)?function[ \t]+\w+[ \t]*\(/u.test(
      trimmed,
    ) ||
    /^(?:export[ \t]+)?(?:interface|type|enum)[ \t]+[A-Z]\w*(?:<[^>\n]{1,120}>)?[ \t]*(?:=|\{|extends\b)/u.test(
      trimmed,
    ) ||
    /^(?:export[ \t]+)?class[ \t]+[A-Z]\w*(?:<[^>\n]{1,120}>)?[ \t]*(?:\{|extends\b|implements\b)/u.test(
      trimmed,
    ) ||
    /^import[ \t]+(?:type[ \t]+)?(?:[^\s\n][^\n]{0,160}[ \t]+from[ \t]+["'][^\n"']+["']|["'][^\n"']+["'])/u.test(
      trimmed,
    ) ||
    /^(?:async[ \t]+)?def[ \t]+\w+[ \t]*\(|^class[ \t]+\w+(?:\([^)\n]{0,120}\))?:|^from[ \t]+[\w.]+[ \t]+import[ \t]+\w+/u.test(
      trimmed,
    ) ||
    /^(?:pub[ \t]+)?(?:async[ \t]+)?(?:fn[ \t]+\w+(?:<[^>\n]{1,120}>)?[ \t]*\(|(?:struct|enum|trait)[ \t]+[A-Z]\w*[ \t]*(?:<|\{|;|\()|impl(?:<[^>\n]{1,120}>)?[ \t]+\w+|use[ \t]+[\w:]+::|let[ \t]+mut[ \t]+\w+[ \t]*[:=])/u.test(
      trimmed,
    ) ||
    /^(?:func[ \t]+(?:\([^)\n]{1,80}\)[ \t]*)?\w+[ \t]*\(|type[ \t]+\w+[ \t]+(?:struct|interface)[ \t]*\{)/u.test(
      trimmed,
    ) ||
    detectSql(trimmed, [trimmed]) ||
    /^(?:\{\s*"[^"]+"\s*:|\[\s*\{)/.test(trimmed) ||
    /^<[a-zA-Z][\w:-]*(?:\s+[^\s<>][^<>]{0,200})?>[^\n]*<\/[a-zA-Z][\w:-]*>$/u.test(trimmed) ||
    /^(?:curl|git|docker|kubectl|npm|pnpm|yarn|bun|vp|cargo|go|python3?|node|ssh|scp|rsync|chmod|chown|mkdir|rm|cp|mv|rg|grep|sed|awk|find|jq)[ \t]+[^\s\n][^\n]{0,240}(?:\||&&|--\w)/u.test(
      trimmed,
    )
  );
}

function hasJsxTag(text: string): boolean {
  // Require real JSX syntax (closing tag, self-closing tag, or JSX attribute), avoiding TS
  // generics like `interface Box<T>` or `Record<string, User>`.
  return (
    /<\/[A-Za-z][\w.-]*>/u.test(text) ||
    /<[A-Z][A-Za-z0-9]*(?:\s+[^\s<>][^<>]{0,160})?\/>/u.test(text) ||
    /<[a-z][\w-]*\s+(?:className|onClick|onChange|onSubmit|aria-[\w-]+)=/u.test(text)
  );
}

function looksLikeMarkdownProse(nonEmpty: ReadonlyArray<string>): boolean {
  if (nonEmpty.length < 2) return false;
  const hasMarkdownHeading = nonEmpty.some((line) => /^#{1,6}[ \t]+\S/.test(line.trim()));
  const hasMarkdownList = nonEmpty.some((line) => MARKDOWN_LIST_ONLY_PATTERN.test(line));
  const hasInlineCodeSpan = nonEmpty.some((line) => /`[^`\n]+`/.test(line));
  if (hasMarkdownHeading && (hasMarkdownList || hasInlineCodeSpan)) {
    return true;
  }
  if (
    nonEmpty.every((line) => MARKDOWN_LIST_ONLY_PATTERN.test(line)) &&
    (!nonEmpty.some((line) => STRONG_CODE_SYMBOL_PATTERN.test(line)) || hasInlineCodeSpan)
  ) {
    return true;
  }
  return false;
}

function detectLanguageFromSnippet(
  snippet: NormalizedSnippet,
  allowSingleLine: boolean,
): DetectedCodeLanguage | null {
  if (isSimpleNonCodeToken(snippet.trimmed)) return null;
  if (snippet.isSingleLine && (!allowSingleLine || !looksLikeSingleLineCode(snippet.trimmed))) {
    return null;
  }

  // Run unambiguous structural detectors before Markdown-prose rejection so YAML with
  // `# comment` + `- item` or Git diffs touching `# comments` are never misclassified as prose.
  const structural = detectStructuralLanguage(snippet);
  if (structural) return structural;

  if (looksLikeMarkdownProse(snippet.nonEmpty)) {
    return null;
  }

  let bestLang: DetectedCodeLanguage | null = null;
  let bestScore = 0;
  for (const [lang, rules] of Object.entries(LANGUAGE_RULES) as Array<
    [DetectedCodeLanguage, ReadonlyArray<{ readonly pattern: RegExp; readonly weight: number }>]
  >) {
    let score = 0;
    for (const rule of rules) {
      if (rule.pattern.test(snippet.trimmed)) {
        score += rule.weight;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
    }
  }

  const threshold = snippet.isSingleLine ? 5 : 4;
  if (!bestLang || bestScore < threshold) return null;

  if (
    bestLang === "javascript" &&
    TS_EXCLUSIVE_PATTERNS.some((pattern) => pattern.test(snippet.trimmed))
  ) {
    bestLang = "typescript";
  }
  if (bestLang === "typescript" && hasJsxTag(snippet.trimmed)) return "tsx";
  if (bestLang === "javascript" && hasJsxTag(snippet.trimmed)) return "jsx";
  if (
    bestLang === "css" &&
    (LANGUAGE_RULES.scss?.some((rule) => rule.pattern.test(snippet.trimmed)) ?? false)
  ) {
    return "scss";
  }
  return bestLang;
}

function looksLikeCodeWithMetadata(snippet: NormalizedSnippet, allowSingleLine: boolean): boolean {
  if (snippet.isSingleLine) {
    return allowSingleLine && looksLikeSingleLineCode(snippet.trimmed);
  }
  // Reject multi-line natural-language prose (e.g. sentences copied from a code comment)
  // even when it happens to contain parenthetical remarks.
  const proseLineCount = snippet.nonEmpty.filter(
    (line) =>
      !STRONG_CODE_SYMBOL_PATTERN.test(line) &&
      /[.!?]\s*$/.test(line.trim()) &&
      line.trim().split(/\s+/).length >= 4,
  ).length;
  if (proseLineCount === snippet.nonEmpty.length) return false;

  if (
    snippet.nonEmpty.some((line) => STRONG_CODE_SYMBOL_PATTERN.test(line)) ||
    snippet.nonEmpty.some((line) => /^(?: {2,}|\t)\S/.test(line)) ||
    snippet.nonEmpty.filter((line) => /^[\w."'-]+\s*[:=]\s*\S/.test(line.trim())).length >= 2
  ) {
    return true;
  }
  return detectLanguageFromSnippet(snippet, allowSingleLine) !== null;
}

export interface DetectPastedCodeInput {
  readonly text: string;
  readonly html?: string | null | undefined;
  readonly vscodeEditorData?: string | null | undefined;
  /** Whether a single-line snippet may be wrapped (false when pasting mid-sentence after prose). */
  readonly allowSingleLine?: boolean | undefined;
}

/**
 * Detects whether a pasted plain-text snippet is source code and returns the canonical
 * `CODE_BLOCK_LANGUAGES` id (e.g. `"typescript"`, `"python"`, `"json"`), or `null` for prose.
 */
export function detectPastedCodeLanguage(
  input: DetectPastedCodeInput,
): DetectedCodeLanguage | null {
  const { text, html, vscodeEditorData, allowSingleLine = true } = input;
  const snippet = normalizeSnippet(text);
  if (!snippet) return null;

  // Never double-wrap text that already contains any Markdown code fence.
  if (snippet.lines.some((line) => FENCE_LINE_PATTERN.test(line))) return null;
  if (snippet.isSingleLine && !allowSingleLine) return null;

  // Tier 1: exact clipboard metadata from VS Code / Cursor / Antigravity or HTML <pre><code>.
  const vsCodeMode = inspectVsCodeEditorData(vscodeEditorData);
  if (vsCodeMode.kind === "ignored-prose") {
    return null;
  }
  const metaLanguage =
    vsCodeMode.kind === "language" ? vsCodeMode.language : extractLanguageFromHtmlCodeBlock(html);
  if (metaLanguage) {
    return looksLikeCodeWithMetadata(snippet, allowSingleLine) ? metaLanguage : null;
  }

  // Tier 2: high-precision zero-dependency syntax heuristic.
  return detectLanguageFromSnippet(snippet, allowSingleLine);
}

function leadingIndentOf(line: string): string {
  return /^[ \t]*/.exec(line)?.[0] ?? "";
}

function commonIndentPrefix(indents: ReadonlyArray<string>): string {
  const first = indents[0];
  if (!first) return "";
  let prefixLen = first.length;
  for (let i = 1; i < indents.length && prefixLen > 0; i += 1) {
    const current = indents[i] ?? "";
    const limit = Math.min(prefixLen, current.length);
    let matched = 0;
    while (matched < limit && first.charCodeAt(matched) === current.charCodeAt(matched)) {
      matched += 1;
    }
    prefixLen = matched;
  }
  return first.slice(0, prefixLen);
}

/**
 * Strips shared leading indentation when code is copied from inside a nested block, including
 * partial first-line selections (e.g. starting at `if (` with subsequent lines deeply indented),
 * while preserving relative indentation and never altering unified `diff` context markers.
 */
export function dedentCodeSnippet(body: string, language: string): string {
  if (language === "diff") return body;
  const lines = body.split("\n");
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return body;

  const allPrefix = commonIndentPrefix(nonEmpty.map(leadingIndentOf));
  if (allPrefix.length > 0) {
    return lines
      .map((line) => (line.trim().length === 0 ? "" : line.slice(allPrefix.length)))
      .join("\n");
  }

  const firstLine = lines[0] ?? "";
  if (nonEmpty.length < 2 || leadingIndentOf(firstLine).length > 0) {
    return body;
  }

  const restNonEmpty = lines.slice(1).filter((line) => line.trim().length > 0);
  const restPrefix = commonIndentPrefix(restNonEmpty.map(leadingIndentOf));
  if (restPrefix.length === 0) return body;

  const firstTrimmed = firstLine.trim();
  const firstOpensBlock = /(?:[{(:[]|=>|\bthen|\bdo)\s*$/u.test(firstTrimmed);
  const hasClosingLineAtRestIndent = restNonEmpty.some(
    (line) =>
      leadingIndentOf(line) === restPrefix &&
      /^[}\])]|^(?:else|catch|finally|end)\b/u.test(line.trim()),
  );
  if (firstOpensBlock && !hasClosingLineAtRestIndent) {
    return body;
  }

  return [
    firstLine,
    ...lines
      .slice(1)
      .map((line) => (line.trim().length === 0 ? "" : line.slice(restPrefix.length))),
  ].join("\n");
}

/**
 * Wraps detected code in a Markdown fenced code block with a fence longer than any
 * backtick run inside the snippet so nested fences never split the block.
 */
export function wrapCodeAsMarkdownFence(
  text: string,
  language: string,
  options?: {
    readonly prependNewline?: boolean | undefined;
    readonly appendNewline?: boolean | undefined;
  },
): string {
  const normalized = normalizeLineEndings(text);
  const hasTrailingNewline = normalized.endsWith("\n");
  const body = dedentCodeSnippet(stripOuterBlankLines(normalized), language);
  const longestRun = [...(body.match(/`{3,}/g) ?? [])].reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const prefix = options?.prependNewline ? "\n" : "";
  const suffix = hasTrailingNewline || options?.appendNewline ? "\n" : "";
  return `${prefix}${fence}${language}\n${body}\n${fence}${suffix}`;
}
