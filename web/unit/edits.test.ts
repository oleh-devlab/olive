import { describe, expect, test } from "vitest";

import { ApiError } from "../src/api";
import type { Column, Context, Draft } from "../src/columns";
import {
  changesOf,
  clashedColumns,
  clashOf,
  columnsHolding,
  draftOf,
  rebase,
  rebaseQuietly,
  readRow,
} from "../src/edits";
import { ROUTINES, TASKS, TIME_BLOCKS } from "../src/tables";
import type { Routine, Task, TimeBlock } from "../src/types";

// The tables' own columns: what is tested is what a row saves.
const tasks = TASKS.columns;
const routines = ROUTINES.columns;
const blocks = TIME_BLOCKS.columns;

const context: Context = {
  items: [],
  limits: {},
  defaults: { duration: 30, priority: 0, max_chunk_duration: null, min_chunk_duration: null, break_duration: 0 },
  groups: [
    { id: 3, name: "Work" },
    { id: 4, name: "Home" },
  ],
};

const task = (changes: Partial<Task> = {}): Task => ({
  id: 1,
  name: "Report",
  description: "Quarterly",
  folder_id: 3,
  duration: 120,
  priority: 5,
  deadline: "2026-12-20T18:00:00+02:00",
  max_chunk_duration: 60,
  min_chunk_duration: null,
  break_duration: 10,
  depends_on: [2],
  ...changes,
});

const routine = (changes: Partial<Routine> = {}): Routine => ({
  id: 1,
  name: "Walk",
  type: "fixed",
  repeat: "daily",
  duration: 30,
  time: "08:00",
  deadline_time: null,
  weekdays: null,
  priority: 0,
  break_duration: 0,
  depends_on: [],
  resume_after: null,
  ...changes,
});

const block = (changes: Partial<TimeBlock> = {}): TimeBlock => ({
  id: 1,
  name: "Sleep",
  repeat: "daily",
  start: "2026-12-01T23:00:00+02:00",
  end: "2026-12-02T07:00:00+02:00",
  ...changes,
});

// A row opened over the item, with these inputs typed over.
const typed = <T>(columns: Column<T>[], item: T, patch: Draft): Draft => ({ ...draftOf(columns, item, context), ...patch });

describe("changesOf", () => {
  test("a row opened and saved as it was changes nothing", () => {
    expect(changesOf(tasks, task(), draftOf(tasks, task(), context), context)).toEqual({});
    expect(changesOf(routines, routine(), draftOf(routines, routine(), context), context)).toEqual({});
    expect(changesOf(blocks, block(), draftOf(blocks, block(), context), context)).toEqual({});
  });

  test("only what was typed over is sent, read as the API takes it", () => {
    const draft = typed(tasks, task(), { duration: "45", depends_on: "2, #5 7", min_chunk_duration: "15" });
    expect(changesOf(tasks, task(), draft, context)).toEqual({ duration: 45, depends_on: [2, 5, 7], min_chunk_duration: 15 });
  });

  test("a field spelt one way in the listing and another in a row is no change", () => {
    // The listing has the deadline with its seconds and offset, the row without.
    expect(task().deadline).toBe("2026-12-20T18:00:00+02:00");
    expect(changesOf(tasks, task(), typed(tasks, task(), { deadline: "2026-12-20T18:00" }), context)).toEqual({});
    // And text is sent trimmed, so spaces typed around it are no change either.
    expect(changesOf(tasks, task(), typed(tasks, task(), { description: "  Quarterly " }), context)).toEqual({});
  });

  test("over a base that cannot be read back, every field is sent", () => {
    // Stored before a rule, say: a length that is not whole minutes.
    const old = task({ duration: 30.5 });
    const draft = typed(tasks, old, { duration: "30", name: "Report v2" });
    expect(changesOf(tasks, old, draft, context)).toEqual(readRow(tasks, draft));
  });

  test("a cleared cell clears its field", () => {
    expect(changesOf(tasks, task(), typed(tasks, task(), { deadline: "", max_chunk_duration: "" }), context)).toEqual({
      deadline: null,
      max_chunk_duration: null,
    });
  });

  test("a folder is picked by its id", () => {
    expect(changesOf(tasks, task(), typed(tasks, task(), { folder_id: "4" }), context)).toEqual({ folder_id: 4 });
    expect(changesOf(tasks, task(), typed(tasks, task(), { folder_id: "" }), context)).toEqual({ folder_id: null });
  });

  test("what cannot be read is refused before anything is sent", () => {
    const unreadable: Draft[] = [{ duration: "abc" }, { duration: "30.5" }, { depends_on: "2, x" }];
    for (const patch of unreadable) {
      expect(() => changesOf(tasks, task(), typed(tasks, task(), patch), context)).toThrow(ApiError);
    }
  });

  test("a routine's time goes where its type says", () => {
    const flexible = typed(routines, routine(), { type: "flexible", clock: "20:00" });
    expect(changesOf(routines, routine(), flexible, context)).toEqual({
      type: "flexible",
      time: null,
      deadline_time: "20:00",
    });
  });

  test("a repeating block is sent on its start's date, whatever date its end was on", () => {
    expect(changesOf(blocks, block(), typed(blocks, block(), { endTime: "06:30" }), context)).toEqual({
      end: "2026-12-01T06:30",
    });
  });
});

describe("rebaseQuietly", () => {
  test("what was typed is carried onto the item as it is now", () => {
    // Time spent from Discord meanwhile: the duration went down.
    const draft = typed(tasks, task(), { name: "Report v2" });
    const moved = rebaseQuietly(tasks, task(), draft, task({ duration: 90 }), context);
    expect(moved).not.toBeNull();
    expect(readRow(tasks, moved!)).toMatchObject({ name: "Report v2", duration: 90 });
  });

  test("not when the same field changed there too", () => {
    const draft = typed(tasks, task(), { duration: "100" });
    expect(rebaseQuietly(tasks, task(), draft, task({ duration: 90 }), context)).toBeNull();
  });

  test("not when what was typed would read differently over it", () => {
    // A time typed as a fixed routine's start would be a flexible one's deadline.
    const draft = typed(routines, routine(), { clock: "09:00" });
    const flexible = routine({ type: "flexible", time: null, deadline_time: "20:00" });
    expect(rebaseQuietly(routines, routine(), draft, flexible, context)).toBeNull();
  });

  test("not when nothing clashes by name but the row would save something else", () => {
    // A time typed into a fixed routine that had none, made flexible meanwhile:
    // the other side changed only the type, the user only the start -- and
    // over the flexible one, the time typed would be saved as its deadline.
    const timeless = routine({ time: null });
    const draft = typed(routines, timeless, { clock: "09:00" });
    const flexible = routine({ type: "flexible", time: null, deadline_time: null });
    expect(changesOf(routines, timeless, draftOf(routines, flexible, context), context)).toEqual({ type: "flexible" });
    expect(rebaseQuietly(routines, timeless, draft, flexible, context)).toBeNull();
  });

  test("an item changed in nothing typed takes what was typed only", () => {
    const draft = typed(blocks, block(), { name: "Night" });
    const moved = rebaseQuietly(blocks, block(), draft, block({ start: "2026-12-01T22:30:00+02:00" }), context);
    expect(readRow(blocks, moved!)).toEqual({
      name: "Night",
      repeat: "daily",
      weekdays: null,
      start: "2026-12-01T22:30",
      end: "2026-12-01T07:00",
    });
  });
});

describe("after a clash", () => {
  test("rebase keeps what was typed and takes the rest from the item", () => {
    const draft = typed(tasks, task(), { duration: "100", name: "Report v2" });
    const moved = rebase(tasks, task(), draft, task({ duration: 90, priority: 8 }), context);
    expect(readRow(tasks, moved)).toMatchObject({ name: "Report v2", duration: 100, priority: 8 });
  });

  test("a key the row does not read as things stand is the item's, not the base's", () => {
    // A daily block's end retimed: the row puts its date on the start's, which
    // a repeating block does not read. Moved to the 5th meanwhile, the block's
    // end date is the 6th -- and made one-off, it ends there, not on the 1st.
    const draft = typed(blocks, block(), { endTime: "06:30", endDate: "2026-12-01" });
    const moved = rebase(
      blocks,
      block(),
      draft,
      block({ start: "2026-12-05T23:00:00+02:00", end: "2026-12-06T07:00:00+02:00" }),
      context,
    );
    expect(readRow(blocks, moved)).toMatchObject({ start: "2026-12-05T23:00", end: "2026-12-05T06:30" });
    expect(readRow(blocks, { ...moved, repeat: "once" }).end).toBe("2026-12-06T06:30");
  });

  test("the cells marked are the server's fields and any that moved would save something else", () => {
    const draft = typed(routines, routine(), { clock: "09:00" });
    const flexible = routine({ type: "flexible", time: null, deadline_time: "20:00" });
    const moved = rebase(routines, routine(), draft, flexible, context);
    const type = routines.findIndex((column) => column.label === "Type");
    const time = routines.findIndex((column) => column.label === "Time");

    // The server named only the type: the time is marked all the same.
    expect(clashedColumns(routines, routine(), draft, flexible, moved, ["type"], context)).toEqual([type, time]);
  });

  test("the columns holding the fields named", () => {
    const draft = draftOf(tasks, task(), context);
    const at = (label: string) => tasks.findIndex((column) => column.label === label);
    expect(columnsHolding(tasks, draft, ["duration", "folder_id"])).toEqual([at("Name"), at("Duration")]);
    expect(columnsHolding(tasks, draft, ["nothing"])).toEqual([]);
  });
});

describe("clashOf", () => {
  test("a 409 with the item as it is now and the fields both changed", () => {
    const error = new ApiError("Changed meanwhile", 409, { item: task({ duration: 90 }), conflicts: ["duration"] });
    expect(clashOf<Task>(error)).toEqual({ item: task({ duration: 90 }), fields: ["duration"] });
  });

  test("anything else is no clash", () => {
    expect(clashOf(new ApiError("Not found", 404, { item: task(), conflicts: [] }))).toBeNull();
    expect(clashOf(new ApiError("Changed meanwhile", 409, { conflicts: ["duration"] }))).toBeNull();
    expect(clashOf(new ApiError("Changed meanwhile", 409, { item: task() }))).toBeNull();
    expect(clashOf(new Error("Changed meanwhile"))).toBeNull();
  });
});
