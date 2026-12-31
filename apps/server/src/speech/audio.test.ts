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
      ...pcm.subarray(6 * frame, (24 + (nativeStreaming ? 52 : 30)) * frame),
    ]);
  }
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
