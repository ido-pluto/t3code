import { describe, expect, it } from "vite-plus/test";

import { buildWhisperInitialPrompt } from "./whisperPrompt.ts";

describe("whisperPrompt", () => {
  it("builds a non-English developer initialPrompt and skips English/auto", () => {
    expect(buildWhisperInitialPrompt("en", ["React"])).toBeUndefined();
    expect(buildWhisperInitialPrompt("auto", ["React"])).toBeUndefined();
    expect(buildWhisperInitialPrompt(undefined, ["React"])).toBeUndefined();

    const hePrompt = buildWhisperInitialPrompt("he", ["Tiptap", "Effect", "React"]);
    expect(hePrompt).toBeDefined();
    expect(hePrompt).toContain("שיחת פיתוח בעברית");
    expect(hePrompt).toContain("Tiptap, Effect, React");
    expect(hePrompt).toContain("npm install");
    expect(hePrompt!.length).toBeLessThanOrEqual(260);
  });
});
