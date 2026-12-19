import { describe, expect, test } from "vitest";

import {
  addDays,
  botClock,
  buildAxis,
  clip,
  clock,
  ENTRY_PX,
  hourRange,
  isPointed,
  LEAST_WAIT_MS,
  LINE_PX,
  plannedDays,
  READ_AFTER_MS,
  type Segment,
  segmentsByDay,
  shortDate,
  SPACING,
  untilNextSolve,
  weekdayOf,
} from "../src/calendar";
import type { EntryType, ScheduleEntry, SolvedSchedule } from "../src/types";

let nextId = 1;
function entry(start: string, end: string, type: EntryType = "task", name = `#${nextId}`): ScheduleEntry {
  return { type, id: nextId++, name, start: `${start}:00+02:00`, end: `${end}:00+02:00`, session: 1, sessions: 1 };
}

const at = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

// The segments of one day, by their entries' names, earliest first.
function day(entries: ScheduleEntry[], date: string): Segment[] {
  return segmentsByDay(entries).get(date) ?? [];
}

describe("days and times", () => {
  test("days are counted on the calendar, across months, years and a clock change", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
    expect(addDays("2026-03-28", 2)).toBe("2026-03-30");
    expect(addDays("2026-10-24", 2)).toBe("2026-10-26");
  });

  test("weekdays count from Monday", () => {
    expect(weekdayOf("2026-12-14")).toBe("Mon");
    expect(weekdayOf("2026-12-18")).toBe("Fri");
    expect(weekdayOf("2026-12-20")).toBe("Sun");
  });

  test("a time of day has no leading nought, a date no year", () => {
    expect(clock(at("09:30"))).toBe("9:30");
    expect(clock(0)).toBe("0:00");
    expect(clock(at("23:05"))).toBe("23:05");
    expect(shortDate("2026-12-08")).toBe("08.12");
  });
});

describe("botClock", () => {
  const moment = Date.parse("2026-12-18T22:30:00Z");

  test("the bot's wall clock, by the offset its solve was written in", () => {
    expect(botClock(moment, "2026-12-18T09:00:00+02:00")).toEqual({ day: "2026-12-19", minute: at("00:30") });
    expect(botClock(moment, "2026-12-18T09:00:00-05:00")).toEqual({ day: "2026-12-18", minute: at("17:30") });
    expect(botClock(moment, "2026-12-18T09:00:00+05:30")).toEqual({ day: "2026-12-19", minute: at("04:00") });
  });

  test("without a solve to go by, the browser's own", () => {
    // The tests run in Kyiv's time: two hours ahead in winter.
    expect(botClock(moment, null)).toEqual({ day: "2026-12-19", minute: at("00:30") });
  });
});

describe("segmentsByDay", () => {
  test("an entry past midnight is drawn on each day it touches", () => {
    const sleep = entry("2026-12-18T23:00", "2026-12-20T07:00", "time_block");
    const days = segmentsByDay([sleep]);
    expect([...days.keys()]).toEqual(["2026-12-18", "2026-12-19", "2026-12-20"]);
    expect(days.get("2026-12-18")).toMatchObject([{ from: at("23:00"), to: 24 * 60, continued: false, continues: true }]);
    expect(days.get("2026-12-19")).toMatchObject([{ from: 0, to: 24 * 60, continued: true, continues: true }]);
    expect(days.get("2026-12-20")).toMatchObject([{ from: 0, to: at("07:00"), continued: true, continues: false }]);
  });

  test("an entry ending at midnight has nothing on the day after, and is not drawn as going on", () => {
    const days = segmentsByDay([entry("2026-12-18T22:00", "2026-12-19T00:00")]);
    expect([...days.keys()]).toEqual(["2026-12-18"]);
    expect(days.get("2026-12-18")).toMatchObject([{ from: at("22:00"), to: 24 * 60, continues: false }]);
  });

  test("one running over a whole day to midnight ends with that day", () => {
    const days = segmentsByDay([entry("2026-12-18T23:00", "2026-12-20T00:00", "time_block")]);
    expect([...days.keys()]).toEqual(["2026-12-18", "2026-12-19"]);
    expect(days.get("2026-12-19")).toMatchObject([{ from: 0, to: 24 * 60, continued: true, continues: false }]);
  });

  test("one beginning and ending at midnight is one whole day", () => {
    const days = segmentsByDay([entry("2026-12-18T00:00", "2026-12-19T00:00", "time_block")]);
    expect([...days.keys()]).toEqual(["2026-12-18"]);
    expect(days.get("2026-12-18")).toMatchObject([{ from: 0, to: 24 * 60, continued: false, continues: false }]);
  });

  test("what overlaps shares the width, as many lanes as the run of overlaps needs", () => {
    const a = entry("2026-12-18T09:00", "2026-12-18T11:00", "time_block", "a");
    const b = entry("2026-12-18T10:00", "2026-12-18T12:00", "time_block", "b");
    // Overlaps b only, and fits back in a's lane once a is over.
    const c = entry("2026-12-18T11:30", "2026-12-18T13:00", "time_block", "c");
    const d = entry("2026-12-18T14:00", "2026-12-18T15:00", "task", "d");
    const lanes = Object.fromEntries(
      day([d, c, b, a], "2026-12-18").map((segment) => [segment.entry.name, [segment.lane, segment.lanes]]),
    );
    expect(lanes).toEqual({ a: [0, 2], b: [1, 2], c: [0, 2], d: [0, 1] });
  });

  test("one entry beginning as another ends does not overlap it", () => {
    const segments = day(
      [entry("2026-12-18T09:00", "2026-12-18T10:00"), entry("2026-12-18T10:00", "2026-12-18T11:00")],
      "2026-12-18",
    );
    expect(segments.map((segment) => segment.lanes)).toEqual([1, 1]);
  });

  test("what begins as a run of overlaps ends is drawn at full width", () => {
    const a = entry("2026-12-18T09:00", "2026-12-18T10:00", "time_block", "a");
    const b = entry("2026-12-18T09:00", "2026-12-18T10:00", "time_block", "b");
    const c = entry("2026-12-18T10:00", "2026-12-18T11:00", "time_block", "c");
    const lanes = Object.fromEntries(
      day([a, b, c], "2026-12-18").map((segment) => [segment.entry.name, segment.lanes]),
    );
    expect(lanes).toEqual({ a: 2, b: 2, c: 1 });
  });

  test("a run of overlaps lasts as long as its longest entry, not its latest", () => {
    // c overlaps only a, which b, beginning later, ends before.
    const a = entry("2026-12-18T09:00", "2026-12-18T12:00", "time_block", "a");
    const b = entry("2026-12-18T09:30", "2026-12-18T10:00", "time_block", "b");
    const c = entry("2026-12-18T10:30", "2026-12-18T11:00", "time_block", "c");
    const lanes = Object.fromEntries(
      day([a, b, c], "2026-12-18").map((segment) => [segment.entry.name, [segment.lane, segment.lanes]]),
    );
    expect(lanes).toEqual({ a: [0, 2], b: [1, 2], c: [1, 2] });
  });

  test("of two starting together, the longer is on the left", () => {
    const short = entry("2026-12-18T09:00", "2026-12-18T09:30", "time_block", "short");
    const long = entry("2026-12-18T09:00", "2026-12-18T12:00", "time_block", "long");
    expect(day([short, long], "2026-12-18").map((segment) => [segment.entry.name, segment.lane])).toEqual([
      ["long", 0],
      ["short", 1],
    ]);
  });
});

describe("plannedDays", () => {
  const schedule = (planning_days: number) => ({ planning_days }) as SolvedSchedule;

  test("from today over the planning horizon", () => {
    expect(plannedDays(schedule(3), new Map(), "2026-12-30")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01"]);
    expect(plannedDays(schedule(0), new Map(), "2026-12-30")).toEqual(["2026-12-30"]);
  });

  test("on to the last thing planned when the solver went further", () => {
    const segments = segmentsByDay([entry("2026-12-21T09:00", "2026-12-21T10:00")]);
    expect(plannedDays(schedule(1), segments, "2026-12-18")).toHaveLength(4);
  });
});

describe("hourRange and clip", () => {
  test("the hours of what is planned, not of time blocks", () => {
    const segments = day(
      [
        entry("2026-12-18T00:00", "2026-12-18T07:00", "time_block"),
        entry("2026-12-18T09:15", "2026-12-18T10:00"),
        entry("2026-12-18T16:00", "2026-12-18T17:10", "fixed_routine"),
      ],
      "2026-12-18",
    );
    expect(hourRange(segments)).toEqual([9, 18]);
  });

  test("none when only time blocks are on the days shown", () => {
    expect(hourRange(day([entry("2026-12-18T00:00", "2026-12-18T07:00", "time_block")], "2026-12-18"))).toBeNull();
  });

  test("a segment is cut to the hours shown, and says where", () => {
    const [sleep] = day([entry("2026-12-18T06:00", "2026-12-18T10:00", "time_block")], "2026-12-18");
    expect(clip(sleep, { from: at("09:00"), to: at("18:00") })).toEqual({
      from: at("09:00"),
      to: at("10:00"),
      cutAbove: true,
      cutBelow: false,
    });
    expect(clip(sleep, { from: at("10:00"), to: at("18:00") })).toBeNull();
  });
});

describe("buildAxis", () => {
  const range = (from: string, to: string) => ({ from: at(from), to: at(to) });

  test("an entry is at least as tall as its text, and a long one taller", () => {
    const segments = day(
      [entry("2026-12-18T09:00", "2026-12-18T09:30"), entry("2026-12-18T09:30", "2026-12-18T12:00")],
      "2026-12-18",
    );
    const axis = buildAxis(segments, range("09:00", "12:00"));
    expect(axis.y(at("09:00"))).toBe(0);
    expect(axis.y(at("09:30"))).toBeCloseTo(ENTRY_PX);
    // 2.5 hours at 24 px each is more than its text needs.
    expect(axis.y(at("12:00")) - axis.y(at("09:30"))).toBeCloseTo(2.5 * SPACING.hourPx);
    expect(axis.height).toBeCloseTo(ENTRY_PX + 2.5 * SPACING.hourPx);
  });

  test("a stretch with nothing in it collapses to a band, and its hours lose their lines", () => {
    const segments = day(
      [entry("2026-12-18T09:00", "2026-12-18T10:00"), entry("2026-12-18T13:00", "2026-12-18T14:00")],
      "2026-12-18",
    );
    const axis = buildAxis(segments, range("09:00", "14:00"));
    expect(axis.pieces.map((piece) => [piece.kind, piece.collapsed])).toEqual([
      ["planned", false],
      ["empty", true],
      ["planned", false],
    ]);
    expect(axis.pieces[1].height).toBe(SPACING.gapPx);
    expect(axis.hours).toEqual([9, 10, 13, 14]);
    // 13 is a band's height under 10 -- too close for a label -- and 14 is the bottom edge.
    expect(axis.labels).toEqual([9, 10]);
  });

  test("a stretch with only a time block in it collapses to one line", () => {
    const segments = day(
      [
        entry("2026-12-18T09:00", "2026-12-18T10:00"),
        entry("2026-12-18T10:00", "2026-12-18T13:00", "time_block"),
        entry("2026-12-18T13:00", "2026-12-18T14:00"),
      ],
      "2026-12-18",
    );
    const axis = buildAxis(segments, range("09:00", "14:00"));
    expect(axis.pieces.map((piece) => [piece.kind, piece.collapsed])).toEqual([
      ["planned", false],
      ["blocked", true],
      ["planned", false],
    ]);
    expect(axis.pieces[1].height).toBeCloseTo(LINE_PX);
  });

  test("blocks joined into one band still get a line each", () => {
    const segments = day(
      [
        entry("2026-12-18T09:00", "2026-12-18T10:00"),
        entry("2026-12-18T10:00", "2026-12-18T12:00", "time_block"),
        entry("2026-12-18T12:00", "2026-12-18T12:30", "time_block"),
        entry("2026-12-18T13:00", "2026-12-18T14:00"),
      ],
      "2026-12-18",
    );
    const axis = buildAxis(segments, range("09:00", "14:00"));
    expect(axis.pieces.map((piece) => piece.kind)).toEqual(["planned", "blocked", "empty", "planned"]);
    expect(axis.y(at("12:00")) - axis.y(at("10:00"))).toBeGreaterThanOrEqual(LINE_PX - 1e-9);
    expect(axis.y(at("12:30")) - axis.y(at("12:00"))).toBeGreaterThanOrEqual(LINE_PX - 1e-9);
  });

  test("a name wrapping to more lines gets the room it says it needs", () => {
    const segments = day([entry("2026-12-18T09:00", "2026-12-18T09:30")], "2026-12-18");
    const axis = buildAxis(segments, range("09:00", "10:00"), () => 70);
    expect(axis.y(at("09:30"))).toBeCloseTo(70);
  });

  test("less spacing for a calendar short of room", () => {
    const segments = day(
      [entry("2026-12-18T09:00", "2026-12-18T10:00"), entry("2026-12-18T13:00", "2026-12-18T14:00")],
      "2026-12-18",
    );
    const tight = buildAxis(segments, range("09:00", "14:00"), undefined, { hourPx: 12, gapPx: 4, linePx: 16 });
    expect(tight.pieces[1].height).toBe(4);
    expect(tight.height).toBeCloseTo(ENTRY_PX + 4 + ENTRY_PX);
  });

  test("lower on the day is lower on the axis", () => {
    const segments = day(
      [
        entry("2026-12-18T08:00", "2026-12-18T09:10"),
        entry("2026-12-18T08:30", "2026-12-18T11:00", "time_block"),
        entry("2026-12-18T15:20", "2026-12-18T15:35"),
      ],
      "2026-12-18",
    );
    const axis = buildAxis(segments, range("08:00", "16:00"));
    for (let minute = at("08:00"); minute < at("16:00"); minute += 5) {
      expect(axis.y(minute + 5)).toBeGreaterThanOrEqual(axis.y(minute));
    }
    expect(axis.y(at("16:00"))).toBeCloseTo(axis.height);
  });

  test("a stretch shorter than its band is drawn as it is, and keeps its hours", () => {
    const segments = day(
      [entry("2026-12-18T09:00", "2026-12-18T09:58"), entry("2026-12-18T10:02", "2026-12-18T11:00")],
      "2026-12-18",
    );
    const axis = buildAxis(segments, range("09:00", "11:00"));
    expect(axis.pieces[1]).toMatchObject({ kind: "empty", collapsed: false });
    expect(axis.pieces[1].height).toBeCloseTo((4 * SPACING.hourPx) / 60);
    expect(axis.hours).toEqual([9, 10, 11]);
  });

  test("a moment outside the hours shown is drawn at their edge", () => {
    const segments = day([entry("2026-12-18T09:00", "2026-12-18T10:00")], "2026-12-18");
    const axis = buildAxis(segments, range("09:00", "10:00"));
    expect(axis.y(at("07:00"))).toBe(0);
    expect(axis.y(at("12:00"))).toBeCloseTo(axis.height);
  });

  test("nothing at all is one thin band", () => {
    const axis = buildAxis([], range("09:00", "17:00"));
    expect(axis.height).toBe(SPACING.gapPx);
    expect(axis.hours).toEqual([9, 17]);
  });
});

describe("what is pointed at in a table", () => {
  const of = (type: EntryType, id: number | string | null): ScheduleEntry => ({ ...entry("09:00", "10:00", type), id });
  const tasks = { from: "table" as const, kind: "task" as const, ids: new Set([1, 2]) };

  test("an entry is picked out by its table and its number", () => {
    expect(isPointed(of("task", 1), tasks)).toBe(true);
    expect(isPointed(of("task", 3), tasks)).toBe(false);
    expect(isPointed(of("task", 1), null)).toBe(false);
  });

  test("a routine's row picks out its fixed and its flexible entries, and no task of the same number", () => {
    const routine = { from: "table" as const, kind: "routine" as const, ids: new Set([1]) };
    expect(isPointed(of("fixed_routine", 1), routine)).toBe(true);
    expect(isPointed(of("flexible_routine", 1), routine)).toBe(true);
    expect(isPointed(of("task", 1), routine)).toBe(false);
    expect(isPointed(of("fixed_routine", 1), tasks)).toBe(false);
    expect(isPointed(of("time_block", 1), { from: "calendar", kind: "time_block", ids: new Set([1]) })).toBe(true);
  });

  test("an entry without a number of its own is never picked out", () => {
    expect(isPointed(of("time_block", null), { from: "table", kind: "time_block", ids: new Set([0]) })).toBe(false);
    expect(isPointed(of("task", "1"), tasks)).toBe(false);
  });
});

describe("untilNextSolve", () => {
  const at = Date.parse("2026-12-19T12:00:00+02:00");

  test("reads again a moment after the bot's timer is due", () => {
    expect(untilNextSolve({ computed_at: "2026-12-19T12:00:00+02:00", update_seconds: 600 }, at)).toBe(
      600_000 + READ_AFTER_MS,
    );
  });

  test("waits at least a while, so a read that found it not yet due is no tight loop", () => {
    expect(untilNextSolve({ computed_at: "2026-12-19T11:00:00+02:00", update_seconds: 600 }, at)).toBe(LEAST_WAIT_MS);
  });

  test("with no timer, or no solve to count from, there is nothing to wait for", () => {
    expect(untilNextSolve({ computed_at: "2026-12-19T12:00:00+02:00", update_seconds: null }, at)).toBeNull();
    expect(untilNextSolve({ computed_at: null, update_seconds: 600 }, at)).toBeNull();
  });

  test("after a read that failed, it counts from the failure, as the bot's timer does", () => {
    const solved = { computed_at: "2026-12-19T11:00:00+02:00", update_seconds: 600 };
    expect(untilNextSolve(solved, at, at - 60_000)).toBe(540_000 + READ_AFTER_MS);
    expect(untilNextSolve({ ...solved, computed_at: null }, at, at)).toBe(600_000 + READ_AFTER_MS);
    expect(untilNextSolve({ ...solved, update_seconds: null }, at, at)).toBeNull();
  });
});
