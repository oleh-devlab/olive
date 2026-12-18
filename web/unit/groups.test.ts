import { describe, expect, test } from "vitest";

import {
  dropBefore,
  listedGroup,
  nextOf,
  placed,
  sectionIds,
  settleGroup,
  stepBefore,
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

  test("a group put before another, or last, as the server puts it", () => {
    expect(names(placed(four, 5, 3))).toEqual(["Garden", "Work", "Home", "Study"]);
    expect(names(placed(four, 3, null))).toEqual(["Home", "Garden", "Study", "Work"]);
    expect(names(placed(four, 3, 6))).toEqual(["Home", "Garden", "Work", "Study"]);
    expect(placed(four, 4, 5)).toEqual(four);
  });

  test("one or a place the page no longer has leaves them as they are", () => {
    expect(placed(four, 9, 3)).toBe(four);
    expect(placed(four, 3, 9)).toBe(four);
  });

  test("what a group is just before now", () => {
    expect(nextOf(four, 3)).toBe(4);
    expect(nextOf(four, 6)).toBeNull();
  });

  test("dropped on a section's upper half it goes above it, on its lower half below it", () => {
    expect(dropBefore(four, 6, 4, false)).toBe(4);
    expect(dropBefore(four, 6, 4, true)).toBe(5);
    expect(dropBefore(four, 3, 6, true)).toBeNull();
    expect(dropBefore(four, 3, 4, true)).toBe(5);
  });

  test("dropped on none's section it goes last", () => {
    expect(dropBefore(four, 3, null, false)).toBeNull();
  });

  test("a drop that leaves it where it is sends nothing", () => {
    // On itself; just below the one above it; just above the one below it; last, onto none.
    expect(dropBefore(four, 4, 4, false)).toBeUndefined();
    expect(dropBefore(four, 4, 3, true)).toBeUndefined();
    expect(dropBefore(four, 4, 5, false)).toBeUndefined();
    expect(dropBefore(four, 6, null, false)).toBeUndefined();
    expect(dropBefore(four, 6, 5, true)).toBeUndefined();
    // Onto a group the page no longer has.
    expect(dropBefore(four, 4, 9, false)).toBeUndefined();
  });

  test("one place up or down from the keyboard, and nothing past either end", () => {
    expect(stepBefore(four, 5, -1)).toBe(4);
    expect(stepBefore(four, 4, 1)).toBe(6);
    expect(stepBefore(four, 5, 1)).toBeNull();
    expect(stepBefore(four, 3, -1)).toBeUndefined();
    expect(stepBefore(four, 6, 1)).toBeUndefined();
    expect(names(placed(four, 5, stepBefore(four, 5, -1)!))).toEqual(["Work", "Garden", "Home", "Study"]);
    expect(names(placed(four, 4, stepBefore(four, 4, 1)!))).toEqual(["Work", "Garden", "Home", "Study"]);
  });
});
