// Hide folders is only a view: the tasks are listed as if there were no
// folders, and a row cannot change what it does not show -- every task stays in
// its folder, and a new one goes into none.

import { addTask, edit, editing, expect, heading, listed, open, row, seed, TASKS, test } from "./fixtures";

test.beforeEach(async ({ page }) => {
  await open(page);
  await seed(page, [
    ["/api/folders", { name: "Work" }],
    ["/api/folders", { name: "Home" }],
    ["/api/tasks", { name: "Write report", duration: 60, folder_id: 1 }],
    ["/api/tasks", { name: "Buy milk", duration: 15, folder_id: 2 }],
    ["/api/tasks", { name: "Loose task", duration: 20 }],
  ]);
});

test("hidden, the tasks are one list with nothing to drag, and this browser remembers it", async ({ page }) => {
  const headings = page.locator(`${TASKS} .group-toggle`);
  await expect(headings).toHaveCount(3);
  await page.getByRole("button", { name: "Hide folders" }).click();

  await expect(headings).toHaveCount(0);
  await expect(page.locator(`${TASKS} [draggable=true]`)).toHaveCount(0);
  expect(await listed(page)).toEqual(["Write report", "Buy milk", "Loose task"]);
  await page.reload();
  await expect(page.getByRole("button", { name: "Show folders" })).toBeVisible();
  await expect(headings).toHaveCount(0);

  await page.getByRole("button", { name: "Show folders" }).click();
  await expect(headings).toHaveCount(3);
  await expect(heading(page, "Work")).toBeVisible();
});

test("hidden, a folder's name finds nothing", async ({ page }) => {
  await page.getByRole("button", { name: "Hide folders" }).click();
  await page.getByPlaceholder("Search tasks").fill("work");
  await expect(page.locator(`${TASKS} tbody`)).toContainText("Nothing matches “work”.");
});

test("hidden, an edited task stays in its folder and a new one goes into none", async ({ page, user }) => {
  // The new row last added into Home; hidden, that is not where it adds.
  await addTask(page, "Groceries", 10, "Home");
  await page.getByRole("button", { name: "Hide folders" }).click();

  await edit(page, "Buy milk");
  await expect(editing(page).locator("select")).toHaveCount(0);
  await editing(page).locator(".in-name").fill("Buy oat milk");
  await editing(page).locator(".in-name").press("Enter");
  await expect(row(page, "Buy oat milk")).toBeVisible();
  await addTask(page, "Fresh one", 15);

  expect(user.task("Buy oat milk").folder_id).toBe(2);
  expect(user.task("Fresh one").folder_id ?? null).toBeNull();
});

test("a folder picked in a row before hiding them is not where the row saves", async ({ page, user }) => {
  await edit(page, "Loose task");
  await editing(page).locator(".in-group").selectOption({ label: "Work" });
  await page.getByRole("button", { name: "Hide folders" }).click();
  await editing(page).locator(".in-name").press("Enter");
  await expect(editing(page)).toHaveCount(0);
  expect(user.task("Loose task").folder_id ?? null).toBeNull();
});
