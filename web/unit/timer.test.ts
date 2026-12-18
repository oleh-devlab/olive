import { describe, expect, test } from "vitest";

import {
  clampMinutes,
  counted,
  formatClock,
  hasCounted,
  isFinished,
  isRunning,
  MAX_MIN,
  minutesToLog,
  pause,
  remaining,
  setMinutes,
  settle,
  start,
  timerFor,
  type TimerState,
} from "../src/timer";
import type { ScheduleEntry } from "../src/types";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-18T10:00:00+02:00");

function entry(start: string, end: string): ScheduleEntry {
  return { type: "task", id: "7", name: "Report", start, end, session: 2, sessions: 3 };
}

const set = (minutes: number): TimerState => ({ ...timerFor(entry("2026-12-18T10:00", "2026-12-18T11:00")), minutes });

describe("timerFor", () => {
  test("a stopped timer for the session's task, set to the session's length", () => {
    expect(timerFor(entry("2026-12-18T10:00:00+02:00", "2026-12-18T10:45:00+02:00"))).toEqual({
      taskId: 7,
      name: "Report",
      session: 2,
      sessions: 3,
      minutes: 45,
      countedMs: 0,
      startedAt: null,
    });
  });

  test("a session longer than the timer goes is cut to its most", () => {
    expect(timerFor(entry("2026-12-18T00:00", "2026-12-19T00:00")).minutes).toBe(MAX_MIN);
  });
});

describe("clampMinutes", () => {
  test("whole minutes between one and the most", () => {
    expect(clampMinutes(25.4)).toBe(25);
    expect(clampMinutes(0)).toBe(1);
    expect(clampMinutes(-10)).toBe(1);
    expect(clampMinutes(Number.NaN)).toBe(1);
    expect(clampMinutes(10_000)).toBe(MAX_MIN);
  });
});

describe("counting", () => {
  test("what it counts comes from the clock, however rarely it was looked at", () => {
    const running = start(set(60), T0);
    expect(isRunning(running)).toBe(true);
    expect(counted(running, T0 + 17 * MINUTE)).toBe(17 * MINUTE);
  });

  test("a pause keeps what was counted, and a restart adds to it", () => {
    const paused = pause(start(set(60), T0), T0 + 10 * MINUTE);
    expect(isRunning(paused)).toBe(false);
    expect(counted(paused, T0 + 50 * MINUTE)).toBe(10 * MINUTE);

    const again = start(paused, T0 + 50 * MINUTE);
    expect(counted(again, T0 + 55 * MINUTE)).toBe(15 * MINUTE);
    expect(remaining(again, T0 + 55 * MINUTE)).toBe(45 * MINUTE);
  });

  test("a clock moved back counts nothing rather than less than nothing", () => {
    expect(counted(start(set(60), T0), T0 - MINUTE)).toBe(0);
  });

  test("it never counts more than it is set to", () => {
    const running = start(set(30), T0);
    expect(counted(running, T0 + 90 * MINUTE)).toBe(30 * MINUTE);
    expect(isFinished(running, T0 + 30 * MINUTE)).toBe(true);
    expect(isFinished(running, T0 + 30 * MINUTE - 1)).toBe(false);
  });

  test("a finished timer does not start again, and a running one is left as it is", () => {
    const done = settle(start(set(5), T0), T0 + 6 * MINUTE);
    expect(start(done, T0 + 7 * MINUTE)).toBe(done);

    const running = start(set(5), T0);
    expect(start(running, T0 + MINUTE)).toBe(running);
    expect(pause(done, T0 + 8 * MINUTE)).toBe(done);
  });

  test("whether it has counted anything", () => {
    const running = start(set(5), T0);
    expect(hasCounted(running, T0)).toBe(false);
    expect(hasCounted(running, T0 + 1)).toBe(true);
  });
});

describe("settle", () => {
  test("a run past its end is stopped at the end, not when the page looked", () => {
    const settled = settle(start(set(25), T0), T0 + 3 * 60 * MINUTE);
    expect(settled.startedAt).toBeNull();
    expect(settled.countedMs).toBe(25 * MINUTE);
  });

  test("anything else is left as it is", () => {
    const running = start(set(25), T0);
    expect(settle(running, T0 + MINUTE)).toBe(running);
    const stopped = set(25);
    expect(settle(stopped, T0)).toBe(stopped);
  });
});

describe("setMinutes", () => {
  test("set shorter than what it counted, the run ends there", () => {
    const shorter = setMinutes(start(set(60), T0), 10, T0 + 20 * MINUTE);
    expect(isRunning(shorter)).toBe(false);
    expect(shorter.countedMs).toBe(10 * MINUTE);
    expect(minutesToLog(shorter, T0 + 30 * MINUTE)).toBe(10);
  });

  test("set longer, it runs on", () => {
    const longer = setMinutes(start(set(30), T0), 90, T0 + 20 * MINUTE);
    expect(isRunning(longer)).toBe(true);
    expect(counted(longer, T0 + 60 * MINUTE)).toBe(60 * MINUTE);
  });

  test("what it is set to is clamped", () => {
    expect(setMinutes(set(30), 0, T0).minutes).toBe(1);
  });
});

describe("minutesToLog", () => {
  test("what it counted, to the nearest minute", () => {
    const running = start(set(60), T0);
    expect(minutesToLog(running, T0 + MINUTE + 29_000)).toBe(1);
    expect(minutesToLog(running, T0 + MINUTE + 30_000)).toBe(2);
    expect(minutesToLog(running, T0 + 29_000)).toBe(0);
  });

  test("never more than it was set to", () => {
    expect(minutesToLog(start(set(20), T0), T0 + 5 * 60 * MINUTE)).toBe(20);
  });
});

describe("formatClock", () => {
  test("mm:ss under an hour, h:mm:ss from one up", () => {
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(61_000)).toBe("01:01");
    expect(formatClock(59 * MINUTE + 59_000)).toBe("59:59");
    expect(formatClock(60 * MINUTE)).toBe("1:00:00");
    expect(formatClock(10 * 60 * MINUTE + 61_000)).toBe("10:01:01");
  });

  test("a second begun shows as whole, so it reads 00:00 only once done", () => {
    expect(formatClock(1)).toBe("00:01");
    expect(formatClock(59_001)).toBe("01:00");
  });

  test("less than nothing shows as nothing", () => {
    expect(formatClock(-5_000)).toBe("00:00");
  });
});
