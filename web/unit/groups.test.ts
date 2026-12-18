import { describe, expect, test } from "vitest";

import { listedGroup, sectionIds, settleGroup, unseenGroup, type Grouping } from "../src/columns";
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
