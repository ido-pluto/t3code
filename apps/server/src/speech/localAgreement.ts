// Self-contained because the native speech worker embeds this factory in Node, Electron, and SEA.
export function createLocalAgreementStream(config?: { readonly tailContextWords?: number }) {
  const tailHoldback = config?.tailContextWords ?? 3;
  const sealedWords: string[] = [];
  let lockedWindowWords: string[] = [];
  let prevWindowWords: string[] = [];
  let lastCommitted = "";
  let lastTentative = "";

  const normalize = (word: string): string =>
    word
      .normalize("NFKC")
      .replace(/\p{M}/gu, "")
      .replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "")
      .replace(/['"`׳״’‘]/gu, "")
      .toLowerCase();

  const tokenize = (text: string): string[] => {
    const cleaned = text
      .trim()
      .replace(/\.\.\.+$/u, "")
      .trim();
    return cleaned.length === 0 ? [] : cleaned.split(/\s+/u);
  };

  const joinWords = (words: readonly string[]): string => {
    let out = "";
    for (const raw of words) {
      const token = raw.trim();
      if (!token) continue;
      if (out.length === 0) out = token;
      else if (/^[,.;:!?)\]]/u.test(token)) out += token;
      else out += ` ${token}`;
    }
    return out;
  };

  /** Aligns `candidate` past already-locked `locked` words without duplicating the seam. */
  const suffixAfterLocked = (locked: readonly string[], candidate: readonly string[]): string[] => {
    if (locked.length === 0) return [...candidate];
    if (candidate.length === 0) return [];

    // Fast path: candidate starts with the same normalized words as `locked`.
    if (candidate.length >= locked.length) {
      let exactPrefix = true;
      for (let i = 0; i < locked.length; i += 1) {
        if (normalize(candidate[i]!) !== normalize(locked[i]!)) {
          exactPrefix = false;
          break;
        }
      }
      if (exactPrefix) return candidate.slice(locked.length);
    }

    // Anchor on the last 1-3 words of `locked` near `locked.length` inside `candidate`.
    const maxAnchor = Math.min(3, locked.length, candidate.length);
    for (let anchorLen = maxAnchor; anchorLen >= 1; anchorLen -= 1) {
      const expectedPos = locked.length - anchorLen;
      let bestPos = -1;
      let bestDist = Infinity;
      for (let pos = 0; pos <= candidate.length - anchorLen; pos += 1) {
        let matches = true;
        for (let i = 0; i < anchorLen; i += 1) {
          const a = normalize(candidate[pos + i]!);
          const b = normalize(locked[locked.length - anchorLen + i]!);
          if (!a || a !== b) {
            matches = false;
            break;
          }
        }
        if (matches) {
          const dist = Math.abs(pos - expectedPos);
          if (dist < bestDist) {
            bestDist = dist;
            bestPos = pos;
          }
        }
      }
      if (bestPos !== -1) {
        return candidate.slice(bestPos + anchorLen);
      }
    }

    return candidate.length > locked.length ? candidate.slice(locked.length) : [];
  };

  const emitIfChanged = (tentativeWords: readonly string[]) => {
    const committed = joinWords([...sealedWords, ...lockedWindowWords]);
    const tentativeText = joinWords(tentativeWords);
    const tentative =
      committed.length > 0 && tentativeText.length > 0 ? ` ${tentativeText}` : tentativeText;
    if (committed === lastCommitted && tentative === lastTentative) return null;
    lastCommitted = committed;
    lastTentative = tentative;
    return { committed, tentative };
  };

  return {
    /**
     * Applies a sliding-window hypothesis from the current open audio window. Locks words that
     * agreed across 2 consecutive passes while holding back `tailContextWords` (default 3) so
     * the trailing phrase keeps full context and can self-correct before committing.
     */
    updateWindow(rawText: string) {
      const currWords = tokenize(rawText);
      if (currWords.length === 0) return null;

      const currTail = suffixAfterLocked(lockedWindowWords, currWords);
      const prevTail = suffixAfterLocked(lockedWindowWords, prevWindowWords);

      let agreed = 0;
      const limit = Math.min(prevTail.length, currTail.length);
      while (agreed < limit) {
        const a = normalize(prevTail[agreed]!);
        const b = normalize(currTail[agreed]!);
        if (a && b ? a === b : prevTail[agreed] === currTail[agreed]) {
          agreed += 1;
        } else {
          break;
        }
      }

      const lockable = Math.max(0, Math.min(agreed, currTail.length - tailHoldback));
      for (let i = 0; i < lockable; i += 1) {
        lockedWindowWords.push(currTail[i]!);
      }
      const remainingTail = currTail.slice(lockable);
      prevWindowWords = [...lockedWindowWords, ...remainingTail];
      return emitIfChanged(remainingTail);
    },

    /**
     * Seals the current open audio window (on a natural VAD pause or Stop), keeping every already
     * committed word intact and committing only the finalized tail words from `finalChunkText`.
     */
    sealChunk(finalChunkText: string) {
      const finalWords = tokenize(finalChunkText);
      const finalTail = suffixAfterLocked(lockedWindowWords, finalWords);
      for (const word of lockedWindowWords) sealedWords.push(word);
      for (const word of finalTail) sealedWords.push(word);
      lockedWindowWords = [];
      prevWindowWords = [];
      return emitIfChanged([]);
    },

    /** Returns the full monotonic committed transcript across all sealed and locked words. */
    fullText(): string {
      return joinWords([...sealedWords, ...lockedWindowWords]);
    },

    reset() {
      sealedWords.length = 0;
      lockedWindowWords = [];
      prevWindowWords = [];
      lastCommitted = "";
      lastTentative = "";
    },
  };
}

/**
 * Strips the classic trailing `"תודה רבה"` Whisper end-of-recording hallucination when the live
 * preview pass never heard it during speech, while preserving intentional `"תודה רבה"` utterances
 * that did appear live. Self-contained so the native speech worker can embed it via `.toString()`.
 */
export function stripUnheardTrailingHallucination(
  finalText: string,
  liveHeardText: string,
): string {
  const trimmed = finalText.trim();
  if (!trimmed) return "";
  const normalizedLive = liveHeardText.normalize("NFKC").replace(/\p{M}/gu, "");
  if (/תודה\s+רבה/u.test(normalizedLive)) {
    return trimmed;
  }
  const normalizedFinal = trimmed.normalize("NFKC").replace(/\p{M}/gu, "");
  const trailingThanks = /(?:^|[\s,–—-]+|(?<=[.!?…]))תודה\s+רבה[\s,.!?…–—]*$/u;
  if (!trailingThanks.test(normalizedFinal)) {
    return trimmed;
  }
  return trimmed
    .replace(
      /(?:^|[\s,–—-]+|(?<=[.!?…]))ת\p{M}*ו\p{M}*ד\p{M}*ה\p{M}*\s+ר\p{M}*ב\p{M}*ה\p{M}*[\s,.!?…–—]*$/u,
      "",
    )
    .trim();
}
