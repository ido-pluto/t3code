import { describe, expect, it } from "vite-plus/test";
import { reconcileLiveDictationWithFinal } from "./liveReconcile.ts";

describe("reconcileLiveDictationWithFinal", () => {
  it("returns the full final transcript when the user made no edits", () => {
    expect(
      reconcileLiveDictationWithFinal(
        "שלום עולם אני בודק",
        "שלום עולם אני בודק",
        "שלום עולם, אני בודק את המערכת.",
      ),
    ).toBe("שלום עולם, אני בודק את המערכת.");
  });

  it("preserves deletion of middle words in Hebrew and appends trailing words from final", () => {
    expect(
      reconcileLiveDictationWithFinal(
        "שלום עולם טעות גדולה אני בודק",
        "שלום עולם אני בודק",
        "שלום עולם, טעות גדולה, אני בודק את המערכת.",
      ),
    ).toBe("שלום עולם, אני בודק את המערכת.");
  });

  it("preserves user word replacement while keeping Whisper punctuation and trailing words", () => {
    expect(
      reconcileLiveDictationWithFinal(
        "שלום אני עובד על נוד היום",
        "שלום אני עובד על Bun היום",
        "שלום, אני עובד על נוד היום בערב.",
      ),
    ).toBe("שלום, אני עובד על Bun היום בערב.");
  });

  it("returns empty string when the user deletes all dictated words and nothing new follows", () => {
    expect(reconcileLiveDictationWithFinal("שלום עולם טעות", "", "שלום עולם, טעות.")).toBe("");
  });

  it("keeps only newly spoken trailing words when the user cleared earlier dictated words", () => {
    expect(
      reconcileLiveDictationWithFinal("טעות ראשונה", "", "טעות ראשונה, עכשיו ממשיכים הלאה."),
    ).toBe("עכשיו ממשיכים הלאה.");
  });

  it("preserves user deletion of trailing committed words", () => {
    expect(
      reconcileLiveDictationWithFinal(
        "hello world wrong words",
        "hello world",
        "Hello world, wrong words.",
      ),
    ).toBe("Hello world,");
  });

  it("preserves pure user insertions between dictated words", () => {
    expect(
      reconcileLiveDictationWithFinal("fix the bug", "fix the urgent bug", "Fix the bug today."),
    ).toBe("Fix the urgent bug today.");
  });

  it("handles slight live-vs-final spelling differences when deleting a word", () => {
    expect(
      reconcileLiveDictationWithFinal(
        "אני פותח את התיקיה החדשה עכשיו",
        "אני פותח את עכשיו",
        "אני פותח את התיקייה החדשה עכשיו.",
      ),
    ).toBe("אני פותח את עכשיו.");
  });

  it("returns empty string when final transcript is empty and user made no edits", () => {
    expect(reconcileLiveDictationWithFinal("um", "um", "")).toBe("");
  });
});
