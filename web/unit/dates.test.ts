import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  describeRepeat,
  displayDateTime,
  formatMinutes,
  formatSeconds,
  isoDate,
  isPast,
  isSoon,
  localToday,
  skippedUntil,
  storedDate,
  timeOf,
  wallClock,
} from "../src/dates";
import type { Routine } from "../src/types";

// Friday afternoon in Kyiv, where the tests run (vitest.config.ts).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T15:00:00+02:00"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("reading the bot's times", () => {
  test("the wall clock an ISO time spells, offset or not", () => {
    expect(wallClock("2026-12-20T18:00:00+02:00")).toBe("2026-12-20T18:00");
    expect(wallClock(null)).toBe("");
    expect(timeOf("2026-12-20T07:05:00-05:00")).toBe("07:05");
    expect(timeOf(undefined)).toBe("");
  });

  test("a date shows its year only when it is not this one", () => {
    expect(displayDateTime("2026-12-20T18:00:00+02:00")).toBe("20.12 18:00");
    expect(displayDateTime("2027-01-02T09:30:00+02:00")).toBe("02.01.2027 09:30");
    expect(displayDateTime(null)).toBe("—");
    expect(displayDateTime("tomorrow")).toBe("—");
  });

  test("past and soon", () => {
    expect(isPast("2026-12-18T14:59:00+02:00")).toBe(true);
    expect(isPast("2026-12-18T15:01:00+02:00")).toBe(false);
    expect(isPast(null)).toBe(false);
    expect(isSoon("2026-12-20T14:59:00+02:00")).toBe(true);
    expect(isSoon("2026-12-20T15:01:00+02:00")).toBe(false);
    expect(isSoon("2026-12-18T14:00:00+02:00")).toBe(false);
  });

  test("today is the local date, not UTC's", () => {
    vi.setSystemTime(new Date("2026-12-18T23:30:00Z"));
    expect(localToday()).toBe("2026-12-19");
  });
});

describe("words for numbers", () => {
  test("minutes in hours and minutes", () => {
    expect(formatMinutes(45)).toBe("45 min");
    expect(formatMinutes(120)).toBe("2 h");
    expect(formatMinutes(150)).toBe("2 h 30 min");
  });

  test("how something repeats", () => {
    expect(describeRepeat("once", null)).toBe("Once");
    expect(describeRepeat("daily", null)).toBe("Daily");
    expect(describeRepeat("weekly", [0, 4])).toBe("Mon, Fri");
    expect(describeRepeat("weekly", null)).toBe("");
  });
});

describe("a routine's skip", () => {
  test("stored dates and a date input's go back and forth", () => {
    expect(isoDate("05.01.2027")).toBe("2027-01-05");
    expect(storedDate("2027-01-05")).toBe("05.01.2027");
    expect(isoDate("2027-01-05")).toBe("");
    expect(storedDate("05.01.2027")).toBeNull();
  });

  test("leaves the routine out up to and including its date, and not after", () => {
    const skipped = (resume_after: string | null) => skippedUntil({ resume_after } as Routine);
    expect(skipped("20.12.2026")).toBe("20.12.2026");
    expect(skipped("18.12.2026")).toBe("18.12.2026");
    expect(skipped("17.12.2026")).toBe("—");
    expect(skipped(null)).toBe("—");
  });
});

describe("formatSeconds", () => {
  test("says a timer the way the page says lengths, without rounding it", () => {
    expect(formatSeconds(45)).toBe("45 s");
    expect(formatSeconds(600)).toBe("10 min");
    expect(formatSeconds(450)).toBe("7 min 30 s");
    expect(formatSeconds(3600)).toBe("1 h");
    expect(formatSeconds(5430)).toBe("1 h 30 min 30 s");
  });
});
