import { expect, it } from "vite-plus/test";
import { createSpeechAudio } from "./audio.ts";

const frame = 512;
const make = (overrides = {}) =>
  createSpeechAudio({
    frameSamples: frame,
    filterSilence: true,
    nativeStreaming: false,
    longForm: false,
    maxAudioMs: 0,
    ...overrides,
  });
const frames = (count: number) =>
  Float32Array.from({ length: count * frame }, (_, i) => (Math.floor(i / frame) + 1) / 1000);
const seconds = (n: number) => Math.floor((n * 16000) / frame);

it("retains pre-roll, onset and offline/streaming tails without duplicating edges", () => {
  for (const nativeStreaming of [false, true]) {
    const audio = make({ nativeStreaming });
    const pcm = frames(100);
    const chunks: Float32Array[] = [];
    for (let i = 0; i < 100; i++) {
      audio.append(pcm.subarray(i * frame, (i + 1) * frame));
      audio.score(i, [i >= 20 && i < 24 ? 0.9 : 0]);
      chunks.push(...audio.take());
    }
    chunks.push(...audio.take(true));
    const retained = chunks.flatMap((chunk) => [...chunk]);
    expect(retained).toEqual([
      ...pcm.subarray(6 * frame, (24 + (nativeStreaming ? 52 : 8)) * frame),
    ]);
  }
});

it("preserves full 960ms mid-utterance pauses while trimming final trailing silence to ~250ms", () => {
  const audio = make({ filterSilence: true });
  // 15 frames voiced (10..24) + 25 frames pause (25..49, 800ms < 960ms tail) + 15 frames voiced (50..64) + 60 frames final silence (65..124)
  const totalFrames = 125;
  const pcm = frames(totalFrames);
  for (let i = 0; i < totalFrames; i++) {
    audio.append(pcm.subarray(i * frame, (i + 1) * frame));
    const voiced = (i >= 10 && i < 25) || (i >= 50 && i < 65);
    audio.score(i, [voiced ? 0.9 : 0]);
  }
  const chunks = audio.take(true);
  expect(chunks).toHaveLength(1);
  // Pre-roll starts at frame 0 (10 - 15 clamped to 0), mid pause 25..49 kept intact, end capped at 65 + 8 = 73.
  expect([...chunks[0]!]).toEqual([...pcm.subarray(0, (65 + 8) * frame)]);
});

it("drops noise-only recordings and isolated trailing clicks on final take(true)", () => {
  // 1. Ambient noise crossing 0.3 onset threshold without strong speech (>= 0.5) -> empty on Stop.
  const noiseOnly = make({ filterSilence: true });
  const noisePcm = frames(60);
  for (let i = 0; i < 60; i++) {
    noiseOnly.append(noisePcm.subarray(i * frame, (i + 1) * frame));
    noiseOnly.score(i, [i >= 15 && i < 25 ? 0.38 : 0]);
  }
  expect(noiseOnly.take(true)).toEqual([]);

  // 2. Near-silent low-RMS audio even with high VAD probability -> empty on Stop.
  const lowRms = make({ filterSilence: true });
  const quietPcm = new Float32Array(40 * frame).fill(0.0005);
  for (let i = 0; i < 40; i++) {
    lowRms.append(quietPcm.subarray(i * frame, (i + 1) * frame));
    lowRms.score(i, [i >= 10 && i < 20 ? 0.9 : 0]);
  }
  expect(lowRms.take(true)).toEqual([]);

  // 3. Real speech followed by silence + a 2-frame click/breath -> trims back to real speech end + 8.
  const withTrailingClick = make({ filterSilence: true });
  const clickPcm = frames(100);
  for (let i = 0; i < 100; i++) {
    withTrailingClick.append(clickPcm.subarray(i * frame, (i + 1) * frame));
    const p = i >= 10 && i < 25 ? 0.9 : i >= 55 && i < 57 ? 0.65 : 0;
    withTrailingClick.score(i, [p]);
  }
  const chunks = withTrailingClick.take(true);
  expect(chunks).toHaveLength(1);
  expect([...chunks[0]!]).toEqual([...clickPcm.subarray(0, (25 + 8) * frame)]);
});

it("plans at pauses while recording and preserves ordered audio and final tails", () => {
  const audio = make({ filterSilence: false });
  const pcm = frames(seconds(100));
  const chunks: Float32Array[] = [];
  for (let start = 0; start < pcm.length; start += frame * 7) {
    const piece = pcm.subarray(start, start + frame * 7);
    audio.append(piece);
    audio.score(
      start / frame,
      Array.from({ length: piece.length / frame }, (_, i) => {
        const t = ((start / frame + i) * frame) / 16000;
        return (t >= 28 && t < 29) || (t >= 55 && t < 56) ? 0 : 1;
      }),
    );
    chunks.push(...audio.take());
  }
  expect(chunks.length).toBeGreaterThan(0);
  expect(chunks[0]!.length / 16000).toBeCloseTo(28.5, 1);
  chunks.push(...audio.take(true));
  expect(Float32Array.from(chunks.flatMap((chunk) => [...chunk]))).toEqual(pcm);
  expect(chunks.every((chunk) => chunk.length <= 40 * 16000)).toBe(true);
  expect(chunks.at(-1)!.length).toBeGreaterThanOrEqual(5 * 16000);
});

it("exposes uncommitted speech via preview() without mutating take() boundaries", () => {
  const audio = make({ filterSilence: true });
  const pcm = frames(60);
  for (let i = 0; i < 60; i++) {
    audio.append(pcm.subarray(i * frame, (i + 1) * frame));
    audio.score(i, [i >= 10 && i < 20 ? 0.9 : 0]);
  }
  const live = audio.preview();
  expect(live.length).toBeGreaterThan(0);
  // Calling preview() twice is non-destructive and take(true) still returns the full utterance.
  expect(audio.preview().length).toBe(live.length);
  const finalChunks = audio.take(true);
  expect(finalChunks.length).toBe(1);
  expect(finalChunks[0]!.length).toBeGreaterThanOrEqual(live.length);
});

it("advances previewStart across pauses without losing full-context take(true) audio", () => {
  const audio = make({ filterSilence: true });
  // 2s voiced (62 frames) + 1.5s silence (47 frames) + 1.5s voiced (47 frames)
  const totalFrames = 156;
  const pcm = frames(totalFrames);
  for (let i = 0; i < 109; i++) {
    audio.append(pcm.subarray(i * frame, (i + 1) * frame));
    audio.score(i, [i < 62 ? 0.9 : 0]);
  }
  const beforePause = audio.previewState();
  expect(beforePause.voicedFrames).toBe(62);
  expect(audio.advancePreviewWindow(1200, 900, 18000)).toBe(true);
  // Immediately after advancing across the pause, previewState has 0 new voiced frames.
  expect(audio.previewState().voicedFrames).toBe(0);

  for (let i = 109; i < totalFrames; i++) {
    audio.append(pcm.subarray(i * frame, (i + 1) * frame));
    audio.score(i, [0.9]);
  }
  const afterResume = audio.previewState();
  expect(afterResume.voicedFrames).toBe(47);
  // Stop still receives the full recording from start=0 (both utterances!).
  const fullChunks = audio.take(true);
  expect(fullChunks.length).toBe(1);
  expect(fullChunks[0]!.length).toBeGreaterThan(
    afterResume.pcm.length + beforePause.pcm.length / 2,
  );
});
