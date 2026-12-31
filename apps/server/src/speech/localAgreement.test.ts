import { describe, expect, it } from "vite-plus/test";

import { createLocalAgreementStream, stripUnheardTrailingHallucination } from "./localAgreement.ts";

describe("createLocalAgreementStream", () => {
  it("holds back 3 trailing context words so the tail can self-correct before locking", () => {
    const stream = createLocalAgreementStream({ tailContextWords: 3 });

    // First pass: nothing agreed across 2 passes yet -> all words stay in revisable tentative tail.
    expect(stream.updateWindow("אני רוצי לקנות היום")).toEqual({
      committed: "",
      tentative: "אני רוצי לקנות היום",
    });

    // Second pass: model self-corrects "רוצי" -> "רוצה" with more context! Because "רוצי" was NOT
    // prematurely locked, the correction succeeds cleanly; only "אני" agreed + has >=3 followers.
    expect(stream.updateWindow("אני רוצה לקנות היום ספר חדש")).toEqual({
      committed: "אני",
      tentative: " רוצה לקנות היום ספר חדש",
    });

    // Third pass: "רוצה לקנות היום" now agrees across passes 2 & 3 with >=3 trailing words!
    expect(stream.updateWindow("אני רוצה לקנות היום ספר חדש בחנות בעיר")).toEqual({
      committed: "אני רוצה לקנות היום ספר",
      tentative: " חדש בחנות בעיר",
    });

    // Natural pause / Stop seals only the unconfirmed tail without ever rewriting locked words.
    expect(stream.sealChunk("אני רוצה לקנות היום ספר חדש בחנות בעיר.")).toEqual({
      committed: "אני רוצה לקנות היום ספר חדש בחנות בעיר.",
      tentative: "",
    });
    expect(stream.fullText()).toBe("אני רוצה לקנות היום ספר חדש בחנות בעיר.");
  });

  it("handles mixed Hebrew and English code-switching across multiple sealed chunks without duplication", () => {
    const stream = createLocalAgreementStream({ tailContextWords: 3 });

    stream.updateWindow("תבדוק את הקובץ של TypeScript בבקשה");
    stream.updateWindow("תבדוק את הקובץ של TypeScript בבקשה עכשיו");
    const sealed1 = stream.sealChunk("תבדוק את הקובץ של TypeScript בבקשה עכשיו.");
    expect(sealed1).toEqual({
      committed: "תבדוק את הקובץ של TypeScript בבקשה עכשיו.",
      tentative: "",
    });

    // Next sentence starts in a fresh window after a pause.
    const next = stream.updateWindow("ותתקן את הבאג ב-API");
    expect(next).toEqual({
      committed: "תבדוק את הקובץ של TypeScript בבקשה עכשיו.",
      tentative: " ותתקן את הבאג ב-API",
    });

    const sealed2 = stream.sealChunk("ותתקן את הבאג ב-API.");
    expect(sealed2).toEqual({
      committed: "תבדוק את הקובץ של TypeScript בבקשה עכשיו. ותתקן את הבאג ב-API.",
      tentative: "",
    });
  });
});

describe("stripUnheardTrailingHallucination", () => {
  it("strips hallucinated trailing 'תודה רבה' when live preview never heard it", () => {
    expect(stripUnheardTrailingHallucination("תודה רבה.", "")).toBe("");
    expect(stripUnheardTrailingHallucination("תודה רבה!", "")).toBe("");
    expect(stripUnheardTrailingHallucination("בוא נממש את זה. תודה רבה.", "בוא נממש את זה")).toBe(
      "בוא נממש את זה.",
    );
    expect(stripUnheardTrailingHallucination("בוא נממש את זה? תודה רבה.", "בוא נממש את זה")).toBe(
      "בוא נממש את זה?",
    );
    expect(stripUnheardTrailingHallucination("בוא נממש את זה, תודה רבה.", "בוא נממש את זה")).toBe(
      "בוא נממש את זה",
    );
    expect(stripUnheardTrailingHallucination("בוא נממש את זה - תודה רבה", "בוא נממש את זה")).toBe(
      "בוא נממש את זה",
    );
  });

  it("preserves intentional 'תודה רבה' when live preview heard it", () => {
    expect(stripUnheardTrailingHallucination("תודה רבה.", "תודה רבה")).toBe("תודה רבה.");
    expect(stripUnheardTrailingHallucination("מעולה, תודה רבה.", "מעולה תודה רבה")).toBe(
      "מעולה, תודה רבה.",
    );
  });
});
