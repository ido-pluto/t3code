export const DETECTABLE_CODE_LANGUAGES = [
  "asm",
  "bash",
  "c",
  "cpp",
  "csharp",
  "css",
  "dart",
  "diff",
  "dockerfile",
  "elixir",
  "go",
  "graphql",
  "haskell",
  "html",
  "java",
  "javascript",
  "json",
  "jsx",
  "kotlin",
  "lua",
  "php",
  "powershell",
  "python",
  "r",
  "ruby",
  "rust",
  "scala",
  "scss",
  "sql",
  "svelte",
  "swift",
  "systemverilog",
  "toml",
  "tsx",
  "typescript",
  "verilog",
  "vhdl",
  "vue",
  "xml",
  "yaml",
  "zig",
] as const;

export type DetectedCodeLanguage = (typeof DETECTABLE_CODE_LANGUAGES)[number];

export const SUPPORTED_CODE_LANGUAGES: ReadonlySet<string> = new Set(DETECTABLE_CODE_LANGUAGES);

export const IGNORED_PROSE_LANGUAGES: ReadonlySet<string> = new Set([
  "",
  "text",
  "txt",
  "plain",
  "plaintext",
  "markdown",
  "md",
  "mdx",
  "log",
  "csv",
  "tsv",
  "scminput",
  "git-commit",
  "git-rebase",
]);

export const LANGUAGE_ALIASES: Readonly<Record<string, DetectedCodeLanguage>> = {
  assembly: "asm",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  fish: "bash",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  "c#": "csharp",
  cs: "csharp",
  docker: "dockerfile",
  dockercompose: "yaml",
  gql: "graphql",
  htm: "html",
  xhtml: "html",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascriptreact: "jsx",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  kt: "kotlin",
  kts: "kotlin",
  patch: "diff",
  ps1: "powershell",
  pwsh: "powershell",
  py: "python",
  python3: "python",
  rb: "ruby",
  rs: "rust",
  s: "asm",
  sv: "systemverilog",
  "system-verilog": "systemverilog",
  svg: "xml",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescriptreact: "tsx",
  yml: "yaml",
};

export type LangScoreRule = {
  readonly pattern: RegExp;
  readonly weight: number;
};

const TS_TYPE_DECL_PATTERN =
  /\b(?:interface|type)[ \t]+[A-Z]\w*(?:<[^>\n]{1,120}>)?[ \t]*(?:=|\{|extends\b)/m;
const TS_IMPORT_TYPE_PATTERN = /\bimport[ \t]+type[ \t]+\{/m;
const TS_KEYWORD_PATTERN =
  /\b(?:readonly|keyof|implements|namespace|declare[ \t]+(?:const|function|module))\b/m;
const TS_TYPE_ANNOTATION_PATTERN =
  /:[ \t]*(?:string|number|boolean|unknown|never|void|Record<|ReadonlyArray<|Promise<)/m;
const TS_TYPED_VAR_PATTERN = /\b(?:const|let|var)[ \t]+\w+[ \t]*:/m;
const TS_AS_CAST_PATTERN = /\bas[ \t]+(?:const|unknown|string|number|[A-Z]\w*)\b/m;

/**
 * TypeScript-only syntax markers used to promote a snippet that scored slightly higher
 * under `javascript` (which shares JS statements like `const =` and `return`).
 */
export const TS_EXCLUSIVE_PATTERNS: ReadonlyArray<RegExp> = [
  TS_TYPE_DECL_PATTERN,
  TS_IMPORT_TYPE_PATTERN,
  TS_KEYWORD_PATTERN,
  TS_TYPE_ANNOTATION_PATTERN,
  TS_TYPED_VAR_PATTERN,
  TS_AS_CAST_PATTERN,
];

/**
 * Weighted linear-time regex rules per language. Every multiline pattern anchors with
 * `[ \t]*` and bounded non-overlapping character classes so even 20KB whitespace-heavy
 * inputs complete in milliseconds with zero catastrophic backtracking.
 */
export const LANGUAGE_RULES: Partial<
  Readonly<Record<DetectedCodeLanguage, ReadonlyArray<LangScoreRule>>>
> = {
  typescript: [
    { pattern: TS_TYPE_DECL_PATTERN, weight: 4 },
    { pattern: TS_IMPORT_TYPE_PATTERN, weight: 5 },
    { pattern: TS_KEYWORD_PATTERN, weight: 3 },
    { pattern: TS_TYPE_ANNOTATION_PATTERN, weight: 3 },
    { pattern: TS_TYPED_VAR_PATTERN, weight: 2 },
    { pattern: TS_AS_CAST_PATTERN, weight: 2 },
    {
      pattern: /^[ \t]*import[ \t]+[^\s\n][^\n]{0,160}[ \t]+from[ \t]+["'][^\n"']+["']/m,
      weight: 2,
    },
    {
      pattern: /^[ \t]*export[ \t]+(?:default[ \t]+)?(?:async[ \t]+)?(?:function|const|class)\b/m,
      weight: 2,
    },
    { pattern: /=>[ \t]*\{/m, weight: 1 },
  ],
  javascript: [
    {
      pattern: /\b(?:const|let|var)[ \t]+(?:\{[^}\n]{1,120}\}|\[[^\]\n]{1,120}\]|\w+)[ \t]*=/m,
      weight: 2,
    },
    {
      pattern: /^[ \t]*import[ \t]+[^\s\n][^\n]{0,160}[ \t]+from[ \t]+["'][^\n"']+["']/m,
      weight: 3,
    },
    {
      pattern: /^[ \t]*export[ \t]+(?:default[ \t]+)?(?:async[ \t]+)?(?:function|const|class)\b/m,
      weight: 3,
    },
    { pattern: /\b(?:module\.exports|require[ \t]*\([ \t]*["'])/m, weight: 4 },
    {
      pattern: /^[ \t]*(?:async[ \t]+)?function[ \t]+\w+[ \t]*\([^)\n]{0,160}\)[ \t]*\{/m,
      weight: 4,
    },
    { pattern: /\breturn[ \t]+[^\s\n;][^\n;]{0,200};?[ \t]*$/m, weight: 1 },
    { pattern: /=>[ \t]*\{/m, weight: 2 },
    { pattern: /\bconsole\.(?:log|error|warn)[ \t]*\(/m, weight: 2 },
    { pattern: /===|!==/m, weight: 1 },
  ],
  python: [
    {
      pattern:
        /^[ \t]*(?:async[ \t]+)?def[ \t]+\w+[ \t]*\([^)\n]{0,200}\)[ \t]*(?:->[ \t]*[^\s:\n][^:\n]{0,120})?:/m,
      weight: 5,
    },
    { pattern: /^[ \t]*class[ \t]+\w+(?:\([^)\n]{0,120}\))?:/m, weight: 4 },
    { pattern: /^[ \t]*from[ \t]+[\w.]+[ \t]+import[ \t]+/m, weight: 4 },
    { pattern: /^[ \t]*if[ \t]+__name__[ \t]*==[ \t]*["']__main__["'][ \t]*:/m, weight: 5 },
    { pattern: /^[ \t]*@[\w.]+(?:\([^)\n]{0,120}\))?[ \t]*$/m, weight: 2 },
    {
      pattern:
        /\b(?:elif[ \t]+[^\s\n:][^\n:]{0,200}:|except[ \t]+\w+|None\b|True\b|False\b|self\.\w+)/m,
      weight: 2,
    },
    { pattern: /^[ \t]*import[ \t]+[\w.]+(?:[ \t]+as[ \t]+\w+)?[ \t]*$/m, weight: 2 },
  ],
  rust: [
    {
      pattern: /\b(?:pub[ \t]+)?(?:async[ \t]+)?fn[ \t]+\w+(?:<[^>\n]{1,120}>)?[ \t]*\(/m,
      weight: 4,
    },
    {
      pattern: /\b(?:let[ \t]+mut|impl(?:<[^>\n]{1,120}>)?[ \t]+\w+|match[ \t]+\w+[ \t]*\{)/m,
      weight: 4,
    },
    { pattern: /\b(?:use[ \t]+(?:std|crate|super)::|#\[derive\(|println!\(|vec!\[)/m, weight: 5 },
    { pattern: /\b(?:Option<|Result<|Vec<|&str\b|&mut\b|::\w+)/m, weight: 2 },
  ],
  go: [
    { pattern: /^[ \t]*package[ \t]+[a-z]\w*[ \t]*$/m, weight: 4 },
    { pattern: /^[ \t]*func[ \t]+(?:\([^)\n]{1,80}\)[ \t]*)?\w+[ \t]*\(/m, weight: 5 },
    { pattern: /:=|\bdefer[ \t]+|\bgo[ \t]+\w+\(/m, weight: 3 },
    { pattern: /\b(?:fmt\.(?:Print|Sprintf|Errorf)|err[ \t]*!=[ \t]*nil)\b/m, weight: 4 },
    { pattern: /\btype[ \t]+\w+[ \t]+(?:struct|interface)[ \t]*\{/m, weight: 4 },
  ],
  bash: [
    { pattern: /^[ \t]*(?:set[ \t]+-[euo]+|export[ \t]+[A-Z_][A-Z0-9_]*=)/m, weight: 4 },
    { pattern: /^[ \t]*if[ \t]+\[\[[^\n]{1,200}\]\]/m, weight: 4 },
    { pattern: /^[ \t]*for[ \t]+\w+[ \t]+in[ \t]+[^\s\n][^\n]{0,200};[ \t]*do\b/m, weight: 4 },
    {
      pattern:
        /^[ \t]*(?:curl|git|docker|kubectl|npm|pnpm|yarn|bun|vp|cargo|gh|ssh|scp|rsync|aws|brew|apt-get|sudo)[ \t]+\S+/m,
      weight: 3,
    },
    {
      pattern:
        /\$\{[A-Za-z_]\w*[^}\n]{0,80}\}|\$\([^)\n]{1,120}\)|\|[ \t]*(?:jq|grep|rg|awk|sed|xargs|head|tail)\b/m,
      weight: 3,
    },
    { pattern: /&&[ \t]*\\?\n/m, weight: 2 },
  ],
  css: [
    { pattern: /@(?:media|keyframes|layer|import|supports)\b/m, weight: 4 },
    {
      pattern:
        /^[ \t]*(?:[.#][\w-]+|[a-z]+(?::[\w-]+)?)[ \t]*\{[^}\n]{1,200}:[ \t]*[^\s;\n][^;\n]{0,200};/m,
      weight: 4,
    },
    {
      pattern:
        /\b(?:display|flex-direction|grid-template|background-color|border-radius|justify-content|align-items)[ \t]*:/m,
      weight: 3,
    },
  ],
  scss: [
    { pattern: /\$[\w-]+[ \t]*:[ \t]*[^\s;\n][^;\n]{0,200};/m, weight: 4 },
    { pattern: /@(?:mixin|include|extend|use)[ \t]+[\w"'-]+/m, weight: 5 },
    { pattern: /&:[\w-]+[ \t]*\{/m, weight: 3 },
  ],
  java: [
    {
      pattern:
        /\b(?:public|private|protected)[ \t]+(?:static[ \t]+)?(?:final[ \t]+)?(?:class|interface|record|enum)[ \t]+\w+/m,
      weight: 5,
    },
    { pattern: /\bSystem\.out\.println[ \t]*\(/m, weight: 5 },
    { pattern: /\b(?:@Override|public[ \t]+static[ \t]+void[ \t]+main[ \t]*\()/m, weight: 5 },
    { pattern: /^[ \t]*import[ \t]+java\.[\w.*]+;/m, weight: 4 },
  ],
  csharp: [
    { pattern: /^[ \t]*using[ \t]+System(?:\.[\w.]+)?;/m, weight: 5 },
    { pattern: /\bnamespace[ \t]+[\w.]+[ \t]*[;{]/m, weight: 4 },
    {
      pattern: /\b(?:Console\.WriteLine|async[ \t]+Task<|var[ \t]+\w+[ \t]*=[ \t]*new[ \t]+)/m,
      weight: 4,
    },
    {
      pattern: /\b(?:public|private)[ \t]+(?:async[ \t]+)?(?:class|record|struct)[ \t]+\w+/m,
      weight: 3,
    },
  ],
  cpp: [
    { pattern: /^[ \t]*#include[ \t]*<[\w./]+>/m, weight: 5 },
    { pattern: /\bstd::(?:string|vector|cout|unique_ptr|shared_ptr|map)\b/m, weight: 5 },
    { pattern: /\b(?:nullptr|constexpr|template[ \t]*<)/m, weight: 4 },
  ],
  swift: [
    { pattern: /^[ \t]*import[ \t]+(?:Foundation|SwiftUI|UIKit|Combine)\b/m, weight: 5 },
    {
      pattern:
        /\b(?:guard[ \t]+let|if[ \t]+let|func[ \t]+\w+\([^)\n]{0,120}\)[ \t]*->|struct[ \t]+\w+[ \t]*:[ \t]*\w+)/m,
      weight: 4,
    },
  ],
  kotlin: [
    {
      pattern:
        /\b(?:data[ \t]+class|sealed[ \t]+class|suspend[ \t]+fun|val[ \t]+\w+[ \t]*:[ \t]*[A-Z])/m,
      weight: 5,
    },
    { pattern: /\bfun[ \t]+\w+[ \t]*\([^)\n]{0,120}\)/m, weight: 4 },
  ],
  php: [
    { pattern: /<\?php\b/m, weight: 6 },
    {
      pattern: /\$[a-zA-Z_]\w*[ \t]*=[ \t]*[^\s;\n][^;\n]{0,200};[\s\S]{0,200}->\w+\(/m,
      weight: 4,
    },
  ],
  ruby: [
    { pattern: /^[ \t]*def[ \t]+\w+(?:\([^)\n]{0,120}\))?[ \t]*$/m, weight: 3 },
    { pattern: /^[ \t]*end[ \t]*$/m, weight: 2 },
    { pattern: /\b(?:do[ \t]*\|\w+\||attr_accessor|require_relative)\b/m, weight: 4 },
  ],
  graphql: [
    {
      pattern:
        /^[ \t]*(?:query|mutation|subscription|fragment|type|input)[ \t]+\w+[ \t]*(?:\([^)\n]{0,120}\))?[ \t]*\{/m,
      weight: 5,
    },
  ],
};
