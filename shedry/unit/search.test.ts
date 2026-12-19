import { describe, expect, test } from "vitest";

import { matchesAll, searchWords } from "../src/search";

const found = (query: string, texts: (string | null | undefined)[], id?: number) =>
  matchesAll(searchWords(query), texts, id);

describe("searchWords", () => {
  test("splits on any whitespace, lowercased, with no empty words", () => {
    expect(searchWords("  Weekly\tREPORT \n draft ")).toEqual(["weekly", "report", "draft"]);
    expect(searchWords("   ")).toEqual([]);
  });
});

describe("matchesAll", () => {
  test("an empty query finds everything", () => {
    expect(found("", [])).toBe(true);
  });

  test("every word has to be found, in any of the texts", () => {
    expect(found("work report", ["Quarterly report", "Work"])).toBe(true);
    expect(found("work memo", ["Quarterly report", "Work"])).toBe(false);
  });

  test("a word is found inside another and across case", () => {
    expect(found("port", ["REPORT"])).toBe(true);
  });

  test("a missing text is skipped, not read as 'null'", () => {
    expect(found("null", ["Gym", null, undefined])).toBe(false);
  });

  test("words do not run together across two texts", () => {
    expect(found("gymwork", ["Gym", "Work"])).toBe(false);
  });

  test("an apostrophe typed one way finds one stored another", () => {
    for (const stored of ["м'ята", "м’ята", "мʼята", "м`ята", "м´ята", "м‘ята"]) {
      expect(found("мʼята", [stored])).toBe(true);
      expect(found("м'ята", [stored])).toBe(true);
    }
  });

  test("a letter composed one way finds one composed another", () => {
    const composed = "caf\u00e9";
    const decomposed = "cafe\u0301";
    expect(found(composed, [decomposed])).toBe(true);
    expect(found(decomposed, [composed])).toBe(true);
  });

  test("#12 is item 12 only: not 120, nor a name that says #12", () => {
    expect(found("#12", ["Anything"], 12)).toBe(true);
    expect(found("#12", ["Anything"], 120)).toBe(false);
    expect(found("#12", ["Fix #12"], 3)).toBe(false);
    expect(found("#12", ["Anything"])).toBe(false);
  });

  test("a number and a word must both hold", () => {
    expect(found("#4 gym", ["Gym"], 4)).toBe(true);
    expect(found("#4 run", ["Gym"], 4)).toBe(false);
  });

  test("a # not followed by digits alone is text", () => {
    expect(found("#urgent", ["Call back #urgent"], 1)).toBe(true);
  });
});
