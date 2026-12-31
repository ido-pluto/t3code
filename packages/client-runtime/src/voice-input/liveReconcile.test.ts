import { describe, expect, it } from "vite-plus/test";
import {
  computeLiveAppendDelta,
  reconcileLiveDictationWithFinal,
  reconcileMultiSegmentLiveDictation,
} from "./liveReconcile.ts";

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

describe("computeLiveAppendDelta", () => {
  it("appends smoothly on exact prefix growth", () => {
    expect(computeLiveAppendDelta("שלום אני", "שלום אני בודק עכשיו")).toBe(" בודק עכשיו");
  });

  it("extracts trailing new words even when an earlier word or punctuation was revised", () => {
    expect(computeLiveAppendDelta("שלום אני בודק", "שלום, אני בודק את הקוד")).toBe(" את הקוד");
  });

  it("does not drop repeated words when anchoring near the previous tail", () => {
    expect(computeLiveAppendDelta("foo bar baz", "foo qux baz hello baz")).toBe(" hello baz");
  });

  it("preserves leading punctuation without injecting a stray space", () => {
    expect(computeLiveAppendDelta("שלום עולם", "שלום עולם, אני")).toBe(", אני");
  });
});

describe("reconcileMultiSegmentLiveDictation", () => {
  it("reconciles dictated segments before and after a pasted code example independently", () => {
    const result = reconcileMultiSegmentLiveDictation(
      [
        { injected: "תבדוק את הקוד הזה טעות", edited: "תבדוק את הקוד הזה" },
        { injected: "למה זה לא עובד", edited: "למה זה לא עובד" },
      ],
      "תבדוק את הקוד הזה, טעות, למה זה לא עובד בכלל?",
    );
    expect(result).toEqual(["תבדוק את הקוד הזה,", "למה זה לא עובד בכלל?"]);
  });

  it("never wipes out a later segment on stop when earlier alignment eats to the end of final", () => {
    const result = reconcileMultiSegmentLiveDictation(
      [
        { injected: "שלום אני בודק את זה", edited: "שלום אני בודק" },
        { injected: "וממשיך לדבר עכשיו", edited: "וממשיך לדבר עכשיו" },
      ],
      "שלום אני בודק את זה",
    );
    expect(result[0]).toBe("שלום אני בודק");
    expect(result[1]).toBe("וממשיך לדבר עכשיו");
  });
});
