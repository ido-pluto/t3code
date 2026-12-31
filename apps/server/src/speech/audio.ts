// Self-contained because the native worker embeds this factory in Node, Electron and SEA.
export function createSpeechAudio(config: {
  frameSamples: number;
  filterSilence: boolean;
  nativeStreaming: boolean;
  longForm: boolean;
  maxAudioMs: number;
}) {
  const rate = 16_000;
  const frame = config.frameSamples;
  const prefill = Math.ceil((450 * rate) / 1000 / frame);
  const onset = Math.ceil((60 * rate) / 1000 / frame);
  // Keep a generous 960ms offline tail so natural mid-sentence pauses (~1.4s with prefill) stay
  // intact without hard-splicing fast consonants, while still trimming long silences and edges.
  const tail = Math.ceil(((config.nativeStreaming ? 1650 : 960) * rate) / 1000 / frame);
  // Cap trailing silence after the last strong speech frame (~250ms) on preview and final Stop so
  // Whisper models do not hallucinate closing phrases ("תודה רבה" / "Thank you") into dead tail.
  const finalTail = Math.ceil((250 * rate) / 1000 / frame);
  // Final-stop noise gates aligned with live preview so ambient noise / clicks never reach Whisper.
  const minFinalStrongVoicedFrames = 4; // ~128ms of high-confidence speech (probs >= 0.5)
  const minStrongSpeechRun = 3; // ~96ms consecutive speech so isolated trailing clicks are trimmed
  const minSpeechRms = 0.0025;
  const eligible = !config.nativeStreaming && !config.longForm;
  // Preserve the existing output-limit headroom and bounded offline retries.
  const maximum = Math.min(
    40 * rate,
    config.maxAudioMs > 0 ? Math.max(1, Math.floor((config.maxAudioMs * rate) / 2000)) : 40 * rate,
  );
  const minimum = Math.min(5 * rate, Math.floor(maximum / 4));
  const target = Math.min(30 * rate, maximum * 0.75);
  const blocks: { start: number; pcm: Float32Array }[] = [];
  const probs: number[] = [];
  const keep: boolean[] = [];
  let length = 0;
  let start = 0;
  let previewStart = 0;
  let streamAt = 0;
  let inSpeech = false;
  let onsetCount = 0;
  let hangover = 0;

  const emptyPcm = new Float32Array(0);
  const rmsOf = (pcm: Float32Array): number => {
    let energy = 0;
    for (let i = 0; i < pcm.length; i += 4) {
      const s = pcm[i]!;
      energy += s * s;
    }
    return Math.sqrt(energy / Math.max(1, Math.ceil(pcm.length / 4)));
  };
  const raw = (from: number, to: number) => {
    const output = new Float32Array(to - from);
    // Binary search for the first block overlapping [from, to) to avoid O(B^2) scans.
    let lo = 0;
    let hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const block = blocks[mid]!;
      if (block.start + block.pcm.length <= from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < blocks.length; i++) {
      const block = blocks[i]!;
      if (block.start >= to) break;
      const left = Math.max(from, block.start);
      const right = Math.min(to, block.start + block.pcm.length);
      if (left < right)
        output.set(block.pcm.subarray(left - block.start, right - block.start), left - from);
    }
    return output;
  };
  const read = (from: number, to: number) => {
    if (from >= to) return emptyPcm;
    if (!config.filterSilence) return raw(from, to);
    const firstFrame = Math.floor(from / frame);
    const lastFrame = Math.floor((to - 1) / frame);
    let hasKept = false;
    for (let f = firstFrame; f <= lastFrame; f++) {
      if (keep[f]) {
        hasKept = true;
        break;
      }
    }
    if (!hasKept) return emptyPcm;
    const pcm = raw(from, to);
    let count = 0;
    for (let at = from; at < to;) {
      const frameIndex = Math.floor(at / frame);
      const end = Math.min(to, (frameIndex + 1) * frame);
      if (keep[frameIndex]) {
        if (count !== at - from) pcm.copyWithin(count, at - from, end - from);
        count += end - at;
      }
      at = end;
    }
    return pcm.subarray(0, count);
  };
  // Silero timestamp hysteresis is separate from the capture filter's 0.3 threshold.
  const pauses = (samples: number, final: boolean) => {
    const segments: { start: number; end: number }[] = [];
    let speechStart: number | undefined;
    let silenceStart: number | undefined;
    for (let i = 0; i < probs.length; i++) {
      const at = i * frame;
      if (probs[i]! >= 0.5) {
        silenceStart = undefined;
        speechStart ??= at;
      } else if (probs[i]! < 0.35 && speechStart !== undefined) {
        silenceStart ??= at;
        if (at - silenceStart >= 0.1 * rate) {
          if (silenceStart - speechStart > 0.25 * rate)
            segments.push({ start: speechStart, end: silenceStart });
          speechStart = silenceStart = undefined;
        }
      }
    }
    if (speechStart !== undefined && samples - speechStart > 0.25 * rate)
      segments.push({ start: speechStart, end: samples });
    const candidates: { cut: number; gap: number }[] = [];
    let end = 0;
    for (const segment of segments) {
      if (segment.start > end)
        candidates.push({
          cut: Math.floor((end + segment.start) / 2),
          gap: (segment.start - end) / rate,
        });
      end = segment.end;
    }
    // An open pause's midpoint can still move, so only final audio uses it.
    if (final && samples > end)
      candidates.push({ cut: Math.floor((end + samples) / 2), gap: (samples - end) / rate });
    return candidates;
  };

  return {
    append(pcm: Float32Array) {
      blocks.push({ start: length, pcm });
      length += pcm.length;
    },
    score(firstFrame: number, scores: readonly number[]) {
      if (firstFrame !== probs.length || scores.some((p) => !Number.isFinite(p) || p < 0 || p > 1))
        throw new Error("Invalid Silero frame sequence.");
      for (const probability of scores) {
        const i = probs.length;
        probs.push(probability);
        keep.push(false);
        const voiced = probability > 0.3;
        if (!inSpeech && voiced) {
          if (++onsetCount >= onset) {
            inSpeech = true;
            hangover = tail;
            onsetCount = 0;
            for (let j = Math.max(0, i - prefill); j <= i; j++) keep[j] = true;
          }
        } else if (inSpeech && voiced) {
          hangover = tail;
          keep[i] = true;
        } else if (inSpeech && hangover > 0) {
          hangover--;
          keep[i] = true;
        } else {
          inSpeech = false;
          onsetCount = 0;
        }
      }
    },
    audio: () => raw(0, length),
    samples: () => length,
    /**
     * Uncommitted voiced speech in the open live-preview window (`previewStart..samples`), plus
     * exact count of high-confidence speech frames (`probs[f] >= 0.5`) so mouse clicks and
     * prefill/tail silence padding never trigger phantom Whisper hallucinations.
     */
    preview(): Float32Array {
      return this.previewState().pcm;
    },
    previewState(): {
      readonly pcm: Float32Array;
      readonly voicedFrames: number;
      readonly trailingSilenceMs: number;
      readonly windowMs: number;
    } {
      const samples = Math.min(length, probs.length * frame);
      const base = Math.max(start, previewStart);
      if (config.nativeStreaming || samples <= base) {
        return { pcm: emptyPcm, voicedFrames: 0, trailingSilenceMs: 0, windowMs: 0 };
      }
      const firstFrame = Math.floor(base / frame);
      const lastFrame = Math.floor((samples - 1) / frame);
      let firstKept = -1;
      let lastKept = -1;
      let lastStrongVoiced = -1;
      let voicedFrames = 0;
      for (let f = firstFrame; f <= lastFrame; f++) {
        if (probs[f]! >= 0.5) {
          voicedFrames += 1;
          lastStrongVoiced = f;
        }
        if (keep[f]) {
          if (firstKept === -1) firstKept = f;
          lastKept = f;
        }
      }
      if (firstKept === -1 || voicedFrames === 0) {
        return { pcm: emptyPcm, voicedFrames: 0, trailingSilenceMs: 0, windowMs: 0 };
      }
      const voicedStart = Math.max(base, firstKept * frame);
      // Cap trailing silence padding in live preview (~250ms past last strong speech) so Whisper
      // does not see a full second of dead silence at the end of pauses.
      const cappedEndFrame = Math.min(lastKept, lastStrongVoiced + finalTail);
      const voicedEnd = Math.min(samples, (cappedEndFrame + 1) * frame);
      const pcm = read(voicedStart, voicedEnd);
      if (pcm.length === 0 || rmsOf(pcm) < minSpeechRms) {
        return { pcm: emptyPcm, voicedFrames: 0, trailingSilenceMs: 0, windowMs: 0 };
      }
      const trailingSilenceMs =
        lastStrongVoiced >= 0
          ? Math.max(0, ((samples - (lastStrongVoiced + 1) * frame) * 1000) / rate)
          : 0;
      return {
        pcm,
        voicedFrames,
        trailingSilenceMs,
        windowMs: ((samples - base) * 1000) / rate,
      };
    },
    /**
     * Advances ONLY the live-preview window cursor (`previewStart`) across a clean pause (or when
     * the live preview window grows long), leaving `start` intact so Stop still decodes the full
     * recording with complete context.
     */
    advancePreviewWindow(minVoicedMs: number, minSilenceMs: number, maxWindowMs: number): boolean {
      const samples = Math.min(length, probs.length * frame);
      const base = Math.max(start, previewStart);
      if (config.nativeStreaming || samples <= base) return false;
      const firstFrame = Math.floor(base / frame);
      const lastFrame = Math.floor((samples - 1) / frame);
      let voicedFrames = 0;
      let lastStrongVoiced = -1;
      for (let f = firstFrame; f <= lastFrame; f++) {
        if (probs[f]! >= 0.5) {
          voicedFrames += 1;
          lastStrongVoiced = f;
        }
      }
      if (lastStrongVoiced === -1) return false;
      const voicedMs = (voicedFrames * frame * 1000) / rate;
      const trailingSilenceMs = Math.max(
        0,
        ((samples - (lastStrongVoiced + 1) * frame) * 1000) / rate,
      );
      const windowMs = ((samples - base) * 1000) / rate;
      if (voicedMs >= minVoicedMs && trailingSilenceMs >= minSilenceMs) {
        const cut = Math.min(samples, Math.floor(((lastStrongVoiced + 1) * frame + samples) / 2));
        if (cut > base) {
          previewStart = cut;
          return true;
        }
      }
      if (windowMs >= maxWindowMs) {
        if (samples > base) {
          previewStart = samples;
          return true;
        }
      }
      return false;
    },
    take(final = false): Float32Array[] {
      const samples = Math.min(length, probs.length * frame);
      // Preserve a very short utterance or syllable stopped before onset confirms.
      if (final && onsetCount > 0)
        for (let i = Math.max(0, probs.length - 1 - prefill); i < probs.length; i++) keep[i] = true;
      if (config.nativeStreaming) {
        const output = read(streamAt, samples);
        let lastKept = streamAt;
        for (let i = Math.floor(streamAt / frame); i < probs.length; i++)
          if (!config.filterSilence || keep[i]) lastKept = Math.min(samples, (i + 1) * frame);
        streamAt = Math.max(lastKept, Math.max(0, samples - prefill * frame));
        return output.length ? [output] : [];
      }
      const chunks: Float32Array[] = [];
      const lookahead = Math.max(minimum, (prefill + onset) * frame);
      if (eligible && samples - start > maximum + (final ? 0 : lookahead)) {
        const candidates = pauses(samples, final);
        while (samples - start > maximum + (final ? 0 : lookahead)) {
          let best: { cut: number; score: number } | undefined;
          let fallback: typeof best;
          for (const candidate of candidates) {
            const position = candidate.cut - start;
            if (position < minimum || position > maximum) continue;
            const offTarget = (position - target) / rate;
            const score =
              Math.min(candidate.gap, 1) - Math.abs(offTarget) * (offTarget > 0 ? 0.1 : 0.05);
            if (!fallback || score > fallback.score) fallback = { cut: candidate.cut, score };
            if (samples - candidate.cut >= minimum && (!best || score > best.score))
              best = { cut: candidate.cut, score };
          }
          const hard =
            start +
            (samples - start < maximum + minimum ? Math.floor((samples - start) / 2) : maximum);
          const cut = (best ?? fallback)?.cut ?? hard;
          const chunk = read(start, cut);
          if (chunk.length) chunks.push(chunk);
          start = cut;
        }
      }
      if (final && samples > start) {
        let finalEnd = samples;
        let hasStrongSpeech = true;
        if (config.filterSilence) {
          const firstFrame = Math.floor(start / frame);
          const lastFrame = Math.floor((samples - 1) / frame);
          let strongCount = 0;
          let run = 0;
          let lastStrongRunEnd = -1;
          let lastAnyStrong = -1;
          for (let f = firstFrame; f <= lastFrame; f++) {
            if (probs[f]! >= 0.5) {
              strongCount += 1;
              lastAnyStrong = f;
              run += 1;
              if (run >= minStrongSpeechRun) {
                lastStrongRunEnd = f;
              }
            } else {
              run = 0;
            }
          }
          const windowFrames = lastFrame - firstFrame + 1;
          const requiredStrong = Math.min(minFinalStrongVoicedFrames, windowFrames);
          if (strongCount < requiredStrong) {
            hasStrongSpeech = false;
          } else {
            const speechEnd = lastStrongRunEnd >= 0 ? lastStrongRunEnd : lastAnyStrong;
            finalEnd = Math.min(samples, (speechEnd + 1 + finalTail) * frame);
          }
        }
        if (hasStrongSpeech) {
          const chunk = read(start, finalEnd);
          if (chunk.length && (!config.filterSilence || rmsOf(chunk) >= minSpeechRms)) {
            chunks.push(chunk);
          }
        }
        start = samples;
      }
      return chunks;
    },
  };
}
