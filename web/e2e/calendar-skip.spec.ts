// A routine's entry in the calendar skips it, as the buttons under each day of
// the Discord message do: clicked, or pressed by the keyboard, it opens the
// skip dialog offering the day it is on, and only ever skips further. A task's
// or a time block's entry is no button. The test server never solves, so the
// schedule the calendar draws is handed to the page here; the page's clock is
// fixed, so a run crossing midnight reads every day the same.

import type { Page } from "@playwright/test";

import { daysAhead, expect, open, status, test, type User } from "./fixtures";

const entry = (page: Page, name: string) => page.locator(".calendar .entry").filter({ hasText: name });
const dialog = (page: Page) => page.locator("#skip-dialog");
const until = (page: Page) => page.locator("#skip-until");
const skipInTable = (page: Page, name: string) =>
  page.locator("#table-routines tr").filter({ hasText: name }).getByRole("button", { name: "Skip" });

// Today in the bot's zone, read once: every date below is counted from it.
const TODAY = daysAhead(0, "").slice(0, 10);
const day = (n: number) => {
  const date = new Date(`${TODAY}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
};
// As the file stores a day, DD.MM.YYYY.
const stored = (n: number) => day(n).split("-").reverse().join(".");
const at = (n: number, time: string) => `${day(n)}T${time}:00+02:00`;
const item = (type: string, id: number, name: string, n: number, from: string, to: string) => ({
  type, id, name, start: at(n, from), end: at(n, to), session: 1, sessions: 1,
});

const GYM = item("fixed_routine", 1, "Gym", 0, "08:00", "09:00");
const READING = item("flexible_routine", 2, "Reading", 1, "18:00", "18:30");

async function planned(page: Page, user: User, { clock = "12:00", skippedUntil = null as string | null } = {}) {
  user.change((data) => {
    data.tasks = [{ id: 1, name: "Report", duration: 60 }] as typeof data.tasks;
    data.routines = [
      { id: 1, name: "Gym", type: "fixed", repeat: "daily", duration: 60, time: "08:00", deadline_time: null },
      {
        id: 2, name: "Reading", type: "flexible", repeat: "daily", duration: 30, time: null, deadline_time: "22:00",
        resume_after: skippedUntil,
      },
    ];
    data.time_blocks = [{ id: 1, name: "Lunch", start: at(0, "13:00"), end: at(0, "14:00"), repeat: "daily" }];
  });
  let items = [GYM, item("task", 1, "Report", 0, "10:00", "11:00"), item("time_block", 1, "Lunch", 0, "13:00", "14:00"), READING];
  await page.clock.setFixedTime(new Date(at(0, clock)));
  await page.route("**/api/schedule", (route) =>
    route.fulfill({
      json: {
        computed_at: at(0, "07:00"),
        status: "OPTIMAL",
        solve_time: 0.1,
        planning_days: 3,
        items,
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
  // What the next read of the schedule answers, as a new solve would.
  return (next: typeof items) => {
    items = next;
  };
}

const resumeAfter = (user: User, id: number) =>
  user.read().routines?.find((routine) => routine.id === id)?.resume_after ?? null;

test("clicking a routine's entry skips it up to the day it is on", async ({ page, user }) => {
  await planned(page, user);
  await expect(entry(page, "Reading")).toHaveAttribute("title", /Click to skip/);
  await entry(page, "Reading").click();
  await expect(dialog(page)).toBeVisible();
  await expect(page.locator("#skip-name")).toHaveText("Reading");
  await expect(until(page)).toHaveValue(day(1));
  await expect(until(page)).toHaveAttribute("min", day(0));

  await dialog(page).getByRole("button", { name: "Skip" }).click();
  await expect(status(page)).toContainText(`Routine #2 is skipped up to and including ${stored(1)}`);
  expect(resumeAfter(user, 2)).toBe(stored(1));
  expect(resumeAfter(user, 1)).toBeNull();
});

test("a day still drawn from before a longer skip does not cut it short", async ({ page, user }) => {
  // Skipped up to the day after tomorrow since the schedule shown was solved,
  // which, not solved again, still draws tomorrow's.
  await planned(page, user, { skippedUntil: stored(2) });
  await entry(page, "Reading").click();
  await dialog(page).getByRole("button", { name: "Skip" }).click();
  await expect(status(page)).toContainText(`already skipped until ${stored(2)}`);
  expect(resumeAfter(user, 2)).toBe(stored(2));

  // The table's ⏭ is /routine skip, which sets the date whatever it was.
  await page.getByRole("tab", { name: /Routines/ }).click();
  await skipInTable(page, "Reading").click();
  await expect(until(page)).toHaveValue(day(0));
  await dialog(page).getByRole("button", { name: "Skip" }).click();
  await expect(status(page)).toContainText(`Routine #2 is skipped up to and including ${stored(0)}`);
  expect(resumeAfter(user, 2)).toBe(stored(0));
});

test.describe("in a browser whose day is already the next one", () => {
  test.use({ timezoneId: "Asia/Tokyo" });

  test("today is the bot's, not the browser's", async ({ page, user }) => {
    // 20:00 in the bot's zone is 03:00 tomorrow in Tokyo.
    await planned(page, user, { clock: "20:00" });
    await entry(page, "Gym").click();
    await expect(until(page)).toHaveValue(day(0));
    await expect(until(page)).toHaveAttribute("min", day(0));
    await dialog(page).getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("tab", { name: /Routines/ }).click();
    await skipInTable(page, "Gym").click();
    await expect(until(page)).toHaveValue(day(0));
    await expect(until(page)).toHaveAttribute("min", day(0));
  });
});

test("a routine's entry is a button the keyboard reaches; a task's and a block's are not", async ({ page, user }) => {
  await planned(page, user);
  const gym = entry(page, "Gym");
  await expect(gym).toHaveRole("button");
  await gym.focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await expect(until(page)).toHaveValue(day(0));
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

test("the focus stays in the calendar when the entry it was on goes with its skip", async ({ page, user }) => {
  const solveAgain = await planned(page, user);
  await entry(page, "Reading").focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  // Solved again after the skip, without it.
  solveAgain([GYM]);
  await page.keyboard.press("Enter");
  await expect(entry(page, "Reading")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Calendar" })).toBeFocused();
});
