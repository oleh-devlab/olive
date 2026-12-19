import { describe, expect, test } from "vitest";

import {
  dropAt,
  listedGroup,
  backTo,
  besideOf,
  movedTo,
  placed,
  sectionIds,
  settleGroup,
  stepAt,
  unseenGroup,
  type Grouping,
} from "../src/columns";
import type { Item, Task } from "../src/types";

const FOLDERS: Grouping<Task> = { field: "folder_id", listKey: "folders", path: "folder", noun: "Folder", none: "No folder" };
const groups: Item[] = [
  { id: 3, name: "Work" },
  { id: 4, name: "Home" },
];
const inFolder = (folder_id: number | null) => ({ folder_id }) as Task;

describe("where an item is listed", () => {
  test("in its group while the listing has it, else under none", () => {
    expect(listedGroup(FOLDERS, inFolder(3), groups)).toBe(3);
    expect(listedGroup(FOLDERS, inFolder(9), groups)).toBeNull();
    expect(listedGroup(FOLDERS, inFolder(null), groups)).toBeNull();
  });

  test("every group in order, then none while anything is in it", () => {
    expect(sectionIds(FOLDERS, [inFolder(4)], groups)).toEqual([3, 4]);
    expect(sectionIds(FOLDERS, [inFolder(4), inFolder(null)], groups)).toEqual([3, 4, null]);
    // A task in a folder deleted meanwhile is listed under none.
    expect(sectionIds(FOLDERS, [inFolder(9)], groups)).toEqual([3, 4, null]);
  });
});

describe("a draft's group", () => {
  test("one the listing no longer has is none", () => {
    expect(settleGroup(FOLDERS, { folder_id: "9" }, groups)).toEqual({ folder_id: "" });
    const kept = { folder_id: "4" };
    expect(settleGroup(FOLDERS, kept, groups)).toBe(kept);
  });

  test("with the groups hidden, a row keeps the item's group whatever was picked", () => {
    expect(unseenGroup(FOLDERS, { name: "x", folder_id: "4" }, inFolder(3), groups)).toEqual({ name: "x", folder_id: "3" });
    expect(unseenGroup(FOLDERS, { folder_id: "4" }, inFolder(null), groups)).toEqual({ folder_id: "" });
  });

  test("and a new row goes into none", () => {
    expect(unseenGroup(FOLDERS, { folder_id: "4" }, null, groups)).toEqual({ folder_id: "" });
  });
});

describe("the order of the groups", () => {
  // Work, Home, Garden, Study.
  const four: Item[] = [
    { id: 3, name: "Work" },
    { id: 4, name: "Home" },
    { id: 5, name: "Garden" },
    { id: 6, name: "Study" },
  ];
  const names = (list: Item[]) => list.map((group) => group.name);

  test("a group put before another, after one, or last, as the server puts it", () => {
    expect(names(placed(four, 5, { before: 3 }))).toEqual(["Garden", "Work", "Home", "Study"]);
    expect(names(placed(four, 3, { before: null }))).toEqual(["Home", "Garden", "Study", "Work"]);
    expect(names(placed(four, 3, { before: 6 }))).toEqual(["Home", "Garden", "Work", "Study"]);
    expect(names(placed(four, 3, { after: 5 }))).toEqual(["Home", "Garden", "Work", "Study"]);
    expect(names(placed(four, 6, { after: 3 }))).toEqual(["Work", "Study", "Home", "Garden"]);
    expect(names(placed(four, 3, { after: 6 }))).toEqual(["Home", "Garden", "Study", "Work"]);
    expect(placed(four, 4, { before: 5 })).toEqual(four);
    expect(placed(four, 4, { after: 3 })).toEqual(four);
  });

  test("one or a place the page no longer has leaves them as they are", () => {
    expect(placed(four, 9, { before: 3 })).toBe(four);
    expect(placed(four, 3, { before: 9 })).toBe(four);
    expect(placed(four, 3, { after: 9 })).toBe(four);
  });

  test("what a group is between now", () => {
    expect(besideOf(four, 3)).toEqual({ prev: null, next: 4 });
    expect(besideOf(four, 5)).toEqual({ prev: 4, next: 6 });
    expect(besideOf(four, 6)).toEqual({ prev: 5, next: null });
    expect(besideOf(four, 9)).toEqual({ prev: null, next: null });
  });

  test("put back before what followed it, or after what went before it if that is gone", () => {
    const moved = placed(four, 4, { before: null });
    expect(backTo(moved, 4, { prev: 3, next: 5 })).toEqual({ before: 5 });
    expect(names(placed(moved, 4, backTo(moved, 4, { prev: 3, next: 5 })!))).toEqual(names(four));
    const garden = moved.filter((group) => group.id !== 5);
    expect(backTo(garden, 4, { prev: 3, next: 5 })).toEqual({ after: 3 });
    // Last, or first, it was: so again, whatever is there now.
    expect(backTo(garden, 6, { prev: 5, next: null })).toEqual({ before: null });
    expect(backTo(garden, 4, { prev: null, next: 5 })).toEqual({ before: 3 });
    expect(backTo([{ id: 4, name: "Home" }], 4, { prev: null, next: 5 })).toEqual({ before: null });
    // Both it was between gone: nothing says where that was.
    expect(backTo(garden.filter((group) => group.id !== 3), 4, { prev: 3, next: 5 })).toBeUndefined();
  });

  test("where a group went, as its notice says it", () => {
    expect(movedTo(four, { before: 4 })).toBe(" above “Home”");
    expect(movedTo(four, { after: 5 })).toBe(" below “Garden”");
    expect(movedTo(four, { before: null })).toBe(" to the end");
    expect(movedTo(four, { after: 9 })).toBe("");
  });

  test("dropped on a section's upper half it goes before its group, on its lower half after it", () => {
    expect(dropAt(four, 6, 4, false)).toEqual({ before: 4 });
    expect(dropAt(four, 6, 4, true)).toEqual({ after: 4 });
    expect(dropAt(four, 3, 6, true)).toEqual({ after: 6 });
    expect(dropAt(four, 3, 4, true)).toEqual({ after: 4 });
  });

  test("dropped on none's section it goes last", () => {
    expect(dropAt(four, 3, null, false)).toEqual({ before: null });
  });

  test("a drop that leaves it where it is sends nothing", () => {
    // On itself; just below the one above it; just above the one below it; last, onto none.
    expect(dropAt(four, 4, 4, false)).toBeUndefined();
    expect(dropAt(four, 4, 4, true)).toBeUndefined();
    expect(dropAt(four, 4, 3, true)).toBeUndefined();
    expect(dropAt(four, 4, 5, false)).toBeUndefined();
    expect(dropAt(four, 6, null, false)).toBeUndefined();
    expect(dropAt(four, 6, 5, true)).toBeUndefined();
    // Onto a group the page no longer has.
    expect(dropAt(four, 4, 9, false)).toBeUndefined();
    expect(dropAt(four, 4, 9, true)).toBeUndefined();
  });

  test("one place up or down from the keyboard, and nothing past either end", () => {
    expect(stepAt(four, 5, -1)).toEqual({ before: 4 });
    expect(stepAt(four, 4, 1)).toEqual({ after: 5 });
    expect(stepAt(four, 5, 1)).toEqual({ after: 6 });
    expect(stepAt(four, 3, -1)).toBeUndefined();
    expect(stepAt(four, 6, 1)).toBeUndefined();
    expect(stepAt(four, 9, 1)).toBeUndefined();
    expect(stepAt(four, 9, -1)).toBeUndefined();
    expect(names(placed(four, 5, stepAt(four, 5, -1)!))).toEqual(["Work", "Garden", "Home", "Study"]);
    expect(names(placed(four, 4, stepAt(four, 4, 1)!))).toEqual(["Work", "Garden", "Home", "Study"]);
  });
});
