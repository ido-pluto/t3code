import { describe, expect, it } from "vite-plus/test";

import { createMonotonicTinyAsrStabilizer, resolveTinyAsrTarget } from "./tinyasr.ts";

describe("resolveTinyAsrTarget", () => {
  it("maps explicit language codes and regional variants to TinyASR model packs", () => {
    expect(resolveTinyAsrTarget("he")).toEqual({ file: "he.tzf.gz", lang: "he" });
    expect(resolveTinyAsrTarget("he-IL")).toEqual({ file: "he.tzf.gz", lang: "he" });
    expect(resolveTinyAsrTarget("en-US")).toEqual({ file: "en-ru-uk.tzf.gz", lang: "en" });
    expect(resolveTinyAsrTarget("zh-TW")).toEqual({ file: "zh.tzf.gz", lang: "zh-Hant" });
    expect(resolveTinyAsrTarget("zh")).toEqual({ file: "zh.tzf.gz", lang: "zh-Hans" });
    expect(resolveTinyAsrTarget("auto")).toBeNull();
    expect(resolveTinyAsrTarget(undefined)).toBeNull();
  });
});

describe("createMonotonicTinyAsrStabilizer", () => {
  it("locks words immediately into editable committed text and shows trailing word immediately", () => {
    const stabilizer = createMonotonicTinyAsrStabilizer();

    // First tick: "שלום," and "אני" lock directly into editable `committed`, while the trailing
    // word "ככה." is shown immediately in `tentative` so the last word is never hidden live.
    expect(
      stabilizer.apply(
        [
          {
            type: "partial",
            open: [{ text: "שלום," }, { text: "אני" }, { text: "ככה." }],
          },
        ],
        0.8,
      ),
    ).toEqual({ committed: "שלום, אני", tentative: " ככה." });

    // Second tick: "בודק" now has "עכשיו" after it -> locks into `committed`, "עכשיו" in `tentative`.
    expect(
      stabilizer.apply(
        [
          {
            type: "partial",
            open: [{ text: "שלום," }, { text: "אני" }, { text: "בודק" }, { text: "עכשיו" }],
          },
        ],
        1.2,
      ),
    ).toEqual({ committed: "שלום, אני בודק", tentative: " עכשיו" });

    // After 450ms pause with no new events, trailing word "עכשיו" promotes into editable `committed`.
    expect(stabilizer.apply([], 1.7)).toEqual({
      committed: "שלום, אני בודק עכשיו",
      tentative: "",
    });

    // Mid-recording commit: preserves already-shown words without duplicating them.
    expect(
      stabilizer.apply(
        [
          {
            type: "commit",
            words: [{ text: "שלום" }, { text: "אני" }, { text: "בודקת" }, { text: "עכשיו." }],
          },
        ],
        2.0,
      ),
    ).toBeNull();

    // A subsequent replace event covering the whole paragraph (with shifted word counts) must not
    // duplicate already-committed words after a pause.
    expect(
      stabilizer.apply(
        [
          {
            type: "replace",
            words: [
              { text: "שלום," },
              { text: "אני" },
              { text: "בודק" },
              { text: "עכשיו." },
              { text: "וממשיך" },
            ],
          },
        ],
        3.0,
      ),
    ).toEqual({ committed: "שלום, אני בודק עכשיו וממשיך", tentative: "" });
  });

  it("never freezes when TinyASR slides or trims its open window shorter than locked words", () => {
    const stabilizer = createMonotonicTinyAsrStabilizer();

    expect(
      stabilizer.apply(
        [
          {
            type: "partial",
            open: [
              { text: "אני" },
              { text: "עובד" },
              { text: "על" },
              { text: "המערכת" },
              { text: "החדשה" },
              { text: "שלי" },
            ],
          },
        ],
        1.0,
      ),
    ).toEqual({ committed: "אני עובד על המערכת החדשה", tentative: " שלי" });

    // TinyASR slides/trims `open` to 4 words (< 5 locked words), starting near the tail.
    expect(
      stabilizer.apply(
        [
          {
            type: "partial",
            open: [{ text: "המערכת" }, { text: "החדשה" }, { text: "ועכשיו" }, { text: "ממשיך" }],
          },
        ],
        1.6,
      ),
    ).toEqual({ committed: "אני עובד על המערכת החדשה ועכשיו", tentative: " ממשיך" });
  });
});
