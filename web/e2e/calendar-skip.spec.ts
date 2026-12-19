// A routine's entry in the calendar skips it, as the buttons under each day of
// the Discord message do: clicked, or pressed by the keyboard, it opens the
// skip dialog offering the day it is on. A task's or a time block's entry is
// no button. The test server never solves, so the schedule the calendar draws
// is handed to the page here.

import type { Page } from "@playwright/test";

import { daysAhead, expect, open, status, test, type User } from "./fixtures";

const entry = (page: Page, name: string) => page.locator(".calendar .entry").filter({ hasText: name });
const dialog = (page: Page) => page.locator("#skip-dialog");
const until = (page: Page) => page.locator("#skip-until");

const at = (day: number, time: string) => daysAhead(day, `${time}:00+02:00`);
const item = (type: string, id: number, name: string, day: number, from: string, to: string) => ({
  type, id, name, start: at(day, from), end: at(day, to), session: 1, sessions: 1,
});

async function planned(page: Page, user: User) {
  user.change((data) => {
    data.tasks = [{ id: 1, name: "Report", duration: 60 }] as typeof data.tasks;
    data.routines = [
      { id: 1, name: "Gym", type: "fixed", repeat: "daily", duration: 60, time: "08:00", deadline_time: null },
      { id: 2, name: "Reading", type: "flexible", repeat: "daily", duration: 30, time: null, deadline_time: "22:00" },
    ];
    data.time_blocks = [{ id: 1, name: "Lunch", start: at(0, "13:00"), end: at(0, "14:00"), repeat: "daily" }];
  });
  await page.route("**/api/schedule", (route) =>
    route.fulfill({
      json: {
        computed_at: at(0, "07:00"),
        status: "OPTIMAL",
        solve_time: 0.1,
        planning_days: 3,
        items: [
          item("fixed_routine", 1, "Gym", 0, "08:00", "09:00"),
          item("task", 1, "Report", 0, "10:00", "11:00"),
          item("time_block", 1, "Lunch", 0, "13:00", "14:00"),
          item("flexible_routine", 2, "Reading", 1, "18:00", "18:30"),
        ],
        skipped_task_ids: [],
        skipped_routines: [],
        update_seconds: null,
        update_exact: true,
        after_changes: false,
      },
    }),
  );
  await open(page);
  await page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "3 days" }).click();
  await expect(entry(page, "Reading")).toBeVisible();
}

// The day as the file stores it, DD.MM.YYYY.
const stored = (day: number) => daysAhead(day, "").slice(0, 10).split("-").reverse().join(".");

test("clicking a routine's entry skips it up to the day it is on", async ({ page, user }) => {
  await planned(page, user);
  await expect(entry(page, "Reading")).toHaveAttribute("title", /Click to skip/);
  await entry(page, "Reading").click();
  await expect(dialog(page)).toBeVisible();
  await expect(page.locator("#skip-name")).toHaveText("Reading");
  await expect(until(page)).toHaveValue(daysAhead(1, "").slice(0, 10));

  await dialog(page).getByRole("button", { name: "Skip" }).click();
  await expect(status(page)).toContainText(`Routine #2 is skipped up to and including ${stored(1)}`);
  expect(user.read().routines?.find((routine) => routine.id === 2)?.resume_after).toBe(stored(1));
  expect(user.read().routines?.find((routine) => routine.id === 1)?.resume_after ?? null).toBeNull();
});

test("a routine's entry is a button the keyboard reaches; a task's and a block's are not", async ({ page, user }) => {
  await planned(page, user);
  const gym = entry(page, "Gym");
  await expect(gym).toHaveRole("button");
  await gym.focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await expect(until(page)).toHaveValue(daysAhead(0, "").slice(0, 10));
  // Cancelled, nothing is written, and the focus is back on the entry.
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  await expect(gym).toBeFocused();
  await page.keyboard.press(" ");
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  expect(user.read().routines?.some((routine) => routine.resume_after)).toBe(false);

  for (const name of ["Report", "Lunch"]) {
    await expect(entry(page, name)).not.toHaveAttribute("role");
    await expect(entry(page, name)).not.toHaveAttribute("tabindex");
    await expect(entry(page, name)).not.toHaveAttribute("title", /Click to skip/);
    await entry(page, name).click();
    await expect(dialog(page)).toBeHidden();
  }
});
