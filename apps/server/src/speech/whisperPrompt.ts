// Bilingual Whisper initialPrompt builder for non-English dictation with embedded English terms.

const DEFAULT_TECH_TERMS = [
  "npm install",
  "git commit",
  "git push",
  "GitHub Actions",
  "TypeScript",
  "React",
  "VS Code",
  "PR",
  "API",
  "Docker",
] as const;

const MAX_INITIAL_PROMPT_CHARS = 260;

/**
 * Builds a concise Whisper `initialPrompt` that primes non-English dictation to keep embedded
 * English software-engineering terms in Latin script instead of phonetic transliteration.
 */
export function buildWhisperInitialPrompt(
  language: string | undefined,
  recognitionWords: ReadonlyArray<string>,
): string | undefined {
  const normalizedLang = language?.trim().toLowerCase().split(/[-_]/u)[0];
  if (!normalizedLang || normalizedLang === "auto" || normalizedLang === "en") {
    return undefined;
  }

  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of [...recognitionWords, ...DEFAULT_TECH_TERMS]) {
    const term = raw.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
  }

  const prefix =
    normalizedLang === "he"
      ? "שיחת פיתוח בעברית עם מונחים באנגלית: "
      : "Software engineering dictation mixing English terms: ";
  let prompt = prefix;
  for (const term of terms) {
    const sep = prompt.length === prefix.length ? "" : ", ";
    if (prompt.length + sep.length + term.length + 1 > MAX_INITIAL_PROMPT_CHARS) break;
    prompt += `${sep}${term}`;
  }
  return `${prompt}.`;
}
