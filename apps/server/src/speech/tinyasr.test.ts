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
  it("locks words immediately once followed by a newer word and never rewrites on commit", () => {
    const stabilizer = createMonotonicTinyAsrStabilizer();

    // First tick: "שלום," and "אני" already have a word after them -> lock immediately, while the
    // trailing unfinished word "ככה." is held back!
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
    ).toEqual({ committed: "", tentative: "שלום, אני" });

    // Second tick: "בודק" now has "עכשיו" after it -> appends smoothly without touching "שלום, אני".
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
    ).toEqual({ committed: "", tentative: "שלום, אני בודק" });

    // Mid-recording commit: preserves already-shown words ("שלום, אני בודק") and only appends the
    // unshown tail ("עכשיו.") so the sentence never jumps while still speaking.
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
    ).toEqual({ committed: "שלום, אני בודק עכשיו.", tentative: "" });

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
    ).toEqual({ committed: "שלום, אני בודק עכשיו. וממשיך", tentative: "" });
  });
});
