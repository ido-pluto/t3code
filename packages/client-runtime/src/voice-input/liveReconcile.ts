/**
 * Reconciles live-streamed dictation text that the user may have edited or deleted while
 * recording against the full-context final transcript produced on stop.
 */

function tokenizeWords(text: string): string[] {
  const trimmed = text.trim();
  return trimmed.length === 0 ? [] : trimmed.split(/\s+/u);
}

function normalizeWord(word: string): string {
  return word
    .normalize("NFKC")
    .replace(/\p{M}/gu, "")
    .replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "")
    .replace(/['"`׳״’‘]/gu, "")
    .toLowerCase();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

function wordSimilarityScore(a: string, b: string): number {
  const na = normalizeWord(a);
  const nb = normalizeWord(b);
  if (!na || !nb) return a === b ? 2 : 0;
  if (na === nb) return 4;
  const minLen = Math.min(na.length, nb.length);
  const maxLen = Math.max(na.length, nb.length);
  if (minLen >= 3 && (na.startsWith(nb) || nb.startsWith(na)) && maxLen - minLen <= 2) {
    return 2;
  }
  const dist = levenshtein(na, nb);
  if (minLen >= 4 && dist === 1) return 2;
  if (minLen >= 7 && dist <= 2) return 1;
  return 0;
}

/** Exact LCS anchors between `base` and `ours` (user-edited version of `base`). */
function exactWordLcs(
  base: ReadonlyArray<string>,
  ours: ReadonlyArray<string>,
): Array<readonly [number, number]> {
  const n = base.length;
  const m = ours.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const baseNorm = normalizeWord(base[i]!);
    for (let j = m - 1; j >= 0; j -= 1) {
      const same =
        base[i] === ours[j] || (baseNorm.length > 0 && baseNorm === normalizeWord(ours[j]!));
      dp[i]![j] = same ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const anchors: Array<readonly [number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const baseNorm = normalizeWord(base[i]!);
    const same =
      base[i] === ours[j] || (baseNorm.length > 0 && baseNorm === normalizeWord(ours[j]!));
    if (same && dp[i]![j] === dp[i + 1]![j + 1]! + 1) {
      anchors.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return anchors;
}

/** Monotonic fuzzy alignment from `base` indices to `theirs` indices. */
function alignBaseToTheirs(
  base: ReadonlyArray<string>,
  theirs: ReadonlyArray<string>,
): Array<number | null> {
  const n = base.length;
  const m = theirs.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  const choice = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      let best = dp[i + 1]![j]!;
      let dir = 1; // skip base
      const skipTheirs = dp[i]![j + 1]!;
      if (skipTheirs > best) {
        best = skipTheirs;
        dir = 2; // skip theirs
      }
      const score = wordSimilarityScore(base[i]!, theirs[j]!);
      if (score > 0) {
        const matchScore = score + dp[i + 1]![j + 1]!;
        if (matchScore >= best) {
          best = matchScore;
          dir = 3; // match
        }
      }
      dp[i]![j] = best;
      choice[i]![j] = dir;
    }
  }
  const map = new Array<number | null>(n).fill(null);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const dir = choice[i]![j];
    if (dir === 3) {
      map[i] = j;
      i += 1;
      j += 1;
    } else if (dir === 2) {
      j += 1;
    } else {
      i += 1;
    }
  }
  return map;
}

/**
 * Merges live-dictated user edits (`editedLiveText`, evolved from `injectedCommitted`) with
 * the accurate full-context `finalTranscript` from the backend model on stop.
 */
export function reconcileLiveDictationWithFinal(
  injectedCommitted: string,
  editedLiveText: string,
  finalTranscript: string,
): string {
  const baseWords = tokenizeWords(injectedCommitted);
  const oursWords = tokenizeWords(editedLiveText);
  const theirsWords = tokenizeWords(finalTranscript);

  if (baseWords.length === 0) return finalTranscript.trim();

  // Fast path: user made no edits to the live dictated text (also ensures empty VAD/Whisper
  // finals do not commit live preview hallucinations).
  if (
    baseWords.length === oursWords.length &&
    baseWords.every((word, idx) => word === oursWords[idx])
  ) {
    return finalTranscript.trim();
  }

  if (theirsWords.length === 0) return editedLiveText.trim();

  // Guard against quadratic DP memory spikes on exceptionally long multi-thousand-word dictations.
  if (baseWords.length * Math.max(oursWords.length, theirsWords.length) > 2_000_000) {
    return editedLiveText.trim() || finalTranscript.trim();
  }

  const baseToTheirs = alignBaseToTheirs(baseWords, theirsWords);
  const matchedCount = baseToTheirs.filter((idx) => idx !== null).length;

  // If the final transcript shares no recognizable words with live preview at all, trust the user.
  if (matchedCount === 0) {
    if (oursWords.length === 0) {
      return theirsWords.length > baseWords.length + 1
        ? theirsWords.slice(baseWords.length).join(" ")
        : "";
    }
    return editedLiveText.trim();
  }

  const anchors = exactWordLcs(baseWords, oursWords);
  const sentinelAnchors: Array<readonly [number, number]> = [
    ...anchors,
    [baseWords.length, oursWords.length],
  ];

  const output: string[] = [];
  let prevB = -1;
  let prevO = -1;
  let nextTheirs = 0;

  for (const [anchorB, anchorO] of sentinelAnchors) {
    const baseGapStart = prevB + 1;
    const baseGapEnd = anchorB;
    const oursGapStart = prevO + 1;
    const oursGapEnd = anchorO;
    const baseGapLen = baseGapEnd - baseGapStart;
    const oursGapLen = oursGapEnd - oursGapStart;
    const isEndSentinel = anchorB === baseWords.length;

    if (baseGapLen > 0) {
      // Advance `nextTheirs` across every `theirs` word belonging to the deleted/replaced base span.
      let maxMapped = -1;
      for (let b = baseGapStart; b < baseGapEnd; b += 1) {
        const mapped = baseToTheirs[b];
        if (mapped != null && mapped > maxMapped) maxMapped = mapped;
      }
      if (maxMapped >= nextTheirs) {
        nextTheirs = maxMapped + 1;
      } else if (!isEndSentinel) {
        const anchorTheirs = baseToTheirs[anchorB];
        if (anchorTheirs != null && anchorTheirs > nextTheirs) {
          nextTheirs = anchorTheirs;
        }
      } else {
        // User deleted/replaced unmatched trailing words at the very end of `base`.
        let unmatchedTailBase = 0;
        for (let b = baseGapEnd - 1; b >= baseGapStart && baseToTheirs[b] === null; b -= 1) {
          unmatchedTailBase += 1;
        }
        nextTheirs = Math.min(theirsWords.length, nextTheirs + unmatchedTailBase);
      }

      if (oursGapLen > 0) {
        for (let o = oursGapStart; o < oursGapEnd; o += 1) {
          output.push(oursWords[o]!);
        }
      }
    } else if (oursGapLen > 0) {
      // Pure user insertion between two kept base words.
      for (let o = oursGapStart; o < oursGapEnd; o += 1) {
        output.push(oursWords[o]!);
      }
    }

    if (!isEndSentinel) {
      const mapped = baseToTheirs[anchorB];
      if (mapped != null && mapped >= nextTheirs) {
        // Include Whisper's extra interstitial words only when the preceding gap was untouched.
        if (baseGapLen === 0 && oursGapLen === 0 && mapped > nextTheirs) {
          for (let t = nextTheirs; t < mapped; t += 1) {
            output.push(theirsWords[t]!);
          }
        }
        output.push(theirsWords[mapped]!);
        nextTheirs = mapped + 1;
      } else {
        output.push(oursWords[anchorO]!);
      }
    }

    prevB = anchorB;
    prevO = anchorO;
  }

  // Append any trailing words spoken after the last live-committed word.
  if (nextTheirs < theirsWords.length) {
    for (let t = nextTheirs; t < theirsWords.length; t += 1) {
      output.push(theirsWords[t]!);
    }
  }

  return output.join(" ").trim();
}

/**
 * Computes the incremental suffix to append when `nextCommitted` arrives after `previousInjected`,
 * preserving punctuation attachment and avoiding false matches on repeated words or empty tokens.
 */
export function computeLiveAppendDelta(previousInjected: string, nextCommitted: string): string {
  if (nextCommitted.length === 0 || nextCommitted === previousInjected) return "";
  if (previousInjected.length === 0) return nextCommitted;
  if (nextCommitted.startsWith(previousInjected)) {
    return nextCommitted.slice(previousInjected.length);
  }

  const prevWords = tokenizeWords(previousInjected);
  const nextWords = tokenizeWords(nextCommitted);
  if (prevWords.length === 0) return nextCommitted;
  if (nextWords.length === 0) return "";

  const formatTail = (words: ReadonlyArray<string>): string => {
    let out = "";
    for (const token of words) {
      if (out.length === 0) out = token;
      else if (/^[,.;:!?)\]]/u.test(token)) out += token;
      else out += ` ${token}`;
    }
    if (out.length === 0) return "";
    return /^[,.;:!?)\]]/u.test(out) ? out : ` ${out}`;
  };

  // Anchor on the last 1-3 non-empty normalized words of `prevWords` nearest to `prevWords.length`.
  const maxAnchor = Math.min(3, prevWords.length, nextWords.length);
  for (let anchorLen = maxAnchor; anchorLen >= 1; anchorLen -= 1) {
    const expectedPos = prevWords.length - anchorLen;
    let bestPos = -1;
    let bestDist = Infinity;
    for (let pos = 0; pos <= nextWords.length - anchorLen; pos += 1) {
      let matches = true;
      for (let i = 0; i < anchorLen; i += 1) {
        const nextNorm = normalizeWord(nextWords[pos + i]!);
        const prevNorm = normalizeWord(prevWords[prevWords.length - anchorLen + i]!);
        if (!prevNorm || nextNorm !== prevNorm) {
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
      return formatTail(nextWords.slice(bestPos + anchorLen));
    }
  }

  // Only slice by length when `prevWords` and `nextWords` share at least one normalized word
  // (avoids gluing words across a total language switch).
  const prevNormSet = new Set(prevWords.map(normalizeWord).filter(Boolean));
  const hasOverlap = nextWords.some((word) => {
    const norm = normalizeWord(word);
    return norm.length > 0 && prevNormSet.has(norm);
  });
  if (hasOverlap && nextWords.length > prevWords.length) {
    return formatTail(nextWords.slice(prevWords.length));
  }
  return "";
}

export interface LiveDictationSegmentInput {
  readonly injected: string;
  readonly edited: string;
}

/**
 * Reconciles multiple live-dictated segments (for example when the user dictated text, pasted a
 * code snippet or pressed Enter, and continued dictating after it) against the single full-context
 * `finalTranscript` while keeping everything between segments (pasted code, chips, newlines) intact.
 */
export function reconcileMultiSegmentLiveDictation(
  segments: ReadonlyArray<LiveDictationSegmentInput>,
  finalTranscript: string,
): string[] {
  if (segments.length === 0) return [];
  if (segments.length === 1) {
    const seg = segments[0]!;
    return [reconcileLiveDictationWithFinal(seg.injected, seg.edited, finalTranscript)];
  }

  const theirsWords = tokenizeWords(finalTranscript);
  const segWordCounts = segments.map((seg) => tokenizeWords(seg.injected).length);
  const combinedBase = segments.flatMap((seg) => tokenizeWords(seg.injected));

  if (combinedBase.length === 0 || theirsWords.length === 0) {
    return segments.map((seg, idx) =>
      idx === segments.length - 1 && combinedBase.length === 0
        ? finalTranscript.trim()
        : seg.edited.trim(),
    );
  }

  // Guard quadratic DP on unusually huge recordings.
  if (combinedBase.length * theirsWords.length > 2_000_000) {
    return segments.map((seg) => seg.edited.trim());
  }

  const baseToTheirs = alignBaseToTheirs(combinedBase, theirsWords);
  const results: string[] = [];
  let baseCursor = 0;
  let theirsStart = 0;

  for (let s = 0; s < segments.length; s += 1) {
    const seg = segments[s]!;
    const count = segWordCounts[s]!;
    const segBaseStart = baseCursor;
    const segBaseEnd = baseCursor + count;
    baseCursor = segBaseEnd;

    let theirsEnd: number;
    if (s === segments.length - 1) {
      theirsEnd = theirsWords.length;
    } else {
      let lastMappedInSeg = -1;
      for (let b = segBaseStart; b < segBaseEnd; b += 1) {
        const mapped = baseToTheirs[b];
        if (mapped != null && mapped > lastMappedInSeg) lastMappedInSeg = mapped;
      }
      let firstMappedAfterSeg = -1;
      for (let b = segBaseEnd; b < combinedBase.length; b += 1) {
        const mapped = baseToTheirs[b];
        if (mapped != null) {
          firstMappedAfterSeg = mapped;
          break;
        }
      }
      if (lastMappedInSeg >= theirsStart) {
        theirsEnd =
          firstMappedAfterSeg > lastMappedInSeg ? firstMappedAfterSeg : lastMappedInSeg + 1;
      } else if (firstMappedAfterSeg >= theirsStart) {
        theirsEnd = firstMappedAfterSeg;
      } else {
        const proportional = Math.round((segBaseEnd / combinedBase.length) * theirsWords.length);
        theirsEnd = Math.max(theirsStart, Math.min(theirsWords.length, proportional));
      }
    }

    const sliceFinal = theirsWords.slice(theirsStart, theirsEnd).join(" ");
    if (sliceFinal.length === 0 && seg.edited.trim().length > 0) {
      // Never wipe out a live-dictated segment that the user saw on screen if the final slice
      // for this segment came back empty due to alignment skew or a missed trailing utterance.
      results.push(seg.edited.trim());
    } else {
      results.push(reconcileLiveDictationWithFinal(seg.injected, seg.edited, sliceFinal));
    }
    theirsStart = theirsEnd;
  }

  return results;
}
