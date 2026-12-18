// Each table's own search lists only what it finds, and never loses sight of
// what the user is working on: the row being edited, and what was just added,
// saved or moved under it.

import type { Page } from "@playwright/test";
import { addTask, BLOCKS, daysAhead, edit, editing, expect, heading, listed, newFolder, open, seed, TASKS, test } from "./fixtures";

const found = (page: Page) => page.locator("#tab-tasks p.sr-only[role=status]");

test.beforeEach(async ({ page }) => {
  await open(page);
  await seed(page, [
    ...Array.from({ length: 12 }, (_, i): [string, object] => [
      "/api/tasks",
      { name: i === 1 ? "Купити мʼяту" : `Task ${i + 1}`, duration: 10 },
    ]),
    [
      "/api/time-blocks",
      { name: "Gym", repeat: "weekly", weekdays: [1], start: `${daysAhead(1, "09:00")}:00`, end: `${daysAhead(1, "10:00")}:00` },
    ],
  ]);
});

test("a number with # finds that item and no other", async ({ page }) => {
  await page.getByPlaceholder("Search tasks").fill("#1");
  await expect.poll(() => listed(page)).toEqual(["Task 1"]);
});

test("an apostrophe finds its look-alikes, and a reader is told how many were found", async ({ page }) => {
  await page.getByPlaceholder("Search tasks").fill("м'ят");
  await expect.poll(() => listed(page)).toEqual(["Купити мʼяту"]);
  await expect(found(page)).toHaveText("1 of 12 tasks found.");
});

test("what is added or saved while searching stays listed until the search changes", async ({ page }) => {
  const search = page.getByPlaceholder("Search tasks");
  await search.fill("м'ят");
  await addTask(page, "Something else", 15);
  await expect.poll(() => listed(page)).toEqual(["Купити мʼяту", "Something else"]);
  await expect(found(page)).toHaveText("1 of 13 tasks found.");

  await edit(page, "Купити мʼяту");
  await editing(page).locator(".in-name").fill("Buy mint");
  await editing(page).locator(".in-name").press("Enter");
  await expect(editing(page)).toHaveCount(0);
  await expect.poll(() => listed(page)).toEqual(["Buy mint", "Something else"]);

  await search.fill("м'ята");
  await expect.poll(() => listed(page)).toEqual([]);
  await expect(page.locator(`${TASKS} tbody`)).toContainText("Nothing matches “м'ята”.");
});

test("a folder's name finds what is in it, and its heading counts what was found", async ({ page }) => {
  await newFolder(page, "Garden");
  await addTask(page, "Water the roses", 20, "Garden");
  await addTask(page, "Prune", 20, "Garden");
  await page.getByPlaceholder("Search tasks").fill("garden");
  await expect.poll(() => listed(page)).toEqual(["Water the roses", "Prune"]);
  await page.getByPlaceholder("Search tasks").fill("roses");
  await expect(heading(page, "Garden")).toContainText("1 of 2");
});

test("a time block is found by how it repeats", async ({ page }) => {
  await page.getByRole("tab", { name: /Time blocks/ }).click();
  await page.getByPlaceholder("Search time blocks").fill("weekly");
  await expect.poll(() => listed(page, BLOCKS)).toEqual(["Gym"]);
});
