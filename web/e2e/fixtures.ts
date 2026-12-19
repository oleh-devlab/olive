// What every page test stands on: a user of its own, signed in, with a schedule
// file the test can read and change the way a slash command elsewhere would,
// and the few ways of finding things on the page the tests share.

import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export interface StoredTask {
  id: number;
  name: string;
  description: string;
  duration: number;
  deadline: string | null;
  priority: number;
  min_chunk_duration: number | null;
  max_chunk_duration: number | null;
  folder_id?: number | null;
}

export interface StoredRoutine {
  id: number;
  name: string;
  type: string;
  repeat: string;
  duration: number;
  time: string | null;
  deadline_time: string | null;
  weekdays?: number[] | null;
  resume_after?: string | null;
}

export interface StoredBlock {
  id: number;
  name: string;
  start: string;
  end: string;
  repeat: string;
  weekdays?: number[];
}

export interface Schedule {
  tasks: StoredTask[];
  routines?: StoredRoutine[];
  time_blocks?: StoredBlock[];
  folders?: { id: number; name: string }[];
  [key: string]: unknown;
}

export interface User {
  /** The user's schedule file as it is on the disk now. */
  read(): Schedule;
  /** Changes the file behind the page's back, as `/task edit` or the agent would. */
  change(edit: (data: Schedule) => void): void;
  task(name: string): StoredTask;
}

export const test = base.extend<{ user: User }>({
  // Every page is opened as a user of its own, signed in.
  page: async ({ page, user }, use) => {
    void user;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // A folder is deleted after `confirm()`.
    page.on("dialog", (dialog) => void dialog.accept());
    await use(page);
    expect(errors, "errors thrown on the page").toEqual([]);
  },

  user: async ({ context, request, baseURL }, use) => {
    const response = await request.get("/__test__/user");
    expect(response.ok()).toBe(true);
    const { cookie_name, cookie, file } = (await response.json()) as { cookie_name: string; cookie: string; file: string };
    await context.addCookies([{ name: cookie_name, value: cookie, url: baseURL! }]);

    const read = (): Schedule => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { tasks: [] });
    await use({
      read,
      change(edit) {
        const data = read();
        edit(data);
        // Whole or not at all, as the bot writes it: the server may be reading.
        writeFileSync(`${file}.tmp`, JSON.stringify(data));
        renameSync(`${file}.tmp`, file);
      },
      task(name) {
        const found = read().tasks.find((task) => task.name === name);
        if (!found) throw new Error(`No task named “${name}” is stored.`);
        return found;
      },
    });
  },
});

export { expect };

export const TASKS = "#table-tasks";
export const ROUTINES = "#table-routines";
export const BLOCKS = "#table-time-blocks";

/** The line the page says what happened on. */
export const status = (page: Page) => page.locator("#status");

/** A listed item's row, by its name as shown -- exactly, so “Alpha” is not “Alpha renamed”. */
export const row = (page: Page, name: string, table = TASKS): Locator =>
  page
    .locator(`${table} tbody tr:not(.group-head)`)
    .filter({ has: page.locator("td.name").getByText(name, { exact: true }) });

/** The row being edited. */
export const editing = (page: Page, table = TASKS) => page.locator(`${table} tr.editing`);

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A folder's heading: its name, then how many it holds (“2”, or “1 of 2” while searching). */
export const heading = (page: Page, name: string) =>
  page
    .locator(`${TASKS} tr.group-head`)
    .filter({ has: page.locator(".group-toggle", { hasText: new RegExp(`^${escaped(name)}\\d+( of \\d+)?$`) }) });

/** Which folder's section a task is listed in, by its heading's name, or null when the folders are hidden. */
export const sectionOf = (page: Page, name: string) =>
  row(page, name).evaluate((tr) => {
    const toggle = tr.closest("tbody")?.querySelector(".group-toggle");
    if (!toggle) return null;
    return [...toggle.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("");
  });

/** The names listed in a table, in the order shown. */
export const listed = (page: Page, table = TASKS) => page.locator(`${table} tbody tr:not(.group-head) td.name`).allTextContents();

/** The page, opened as the user, with its listings read. */
export async function open(page: Page) {
  await page.goto("/");
  await expect(page.locator(`${TASKS} tfoot .in-name`)).toBeVisible();
}

export async function newFolder(page: Page, name: string) {
  await page.getByRole("button", { name: "New folder" }).click();
  await page.locator("#folder-name").fill(name);
  await page.locator("#folder-name").press("Enter");
  await expect(heading(page, name)).toBeVisible();
}

/** Writes through the API as the page does -- from the page, so the server sees its origin -- and reads again. */
export async function seed(page: Page, writes: [path: string, body: object][]) {
  await page.evaluate(async (writes) => {
    for (const [path, body] of writes) {
      const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    }
  }, writes);
  await page.reload();
  await expect(page.locator(`${TASKS} tfoot .in-name`)).toBeVisible();
}

/** Adds a task from the table's own new row, into a folder or into none. */
export async function addTask(page: Page, name: string, minutes: number, folder?: string) {
  if (folder) await page.getByRole("button", { name: `Add a task to “${folder}”` }).click();
  else if (await page.locator(`${TASKS} tfoot .in-group`).count()) {
    await page.locator(`${TASKS} tfoot .in-group`).selectOption("");
  }
  await page.locator(`${TASKS} tfoot .in-name`).fill(name);
  await page.locator(`${TASKS} tfoot input[type=number]`).first().fill(String(minutes));
  await page.locator(`${TASKS} tfoot .in-name`).press("Enter");
  await expect(row(page, name)).toBeVisible();
}

/** Opens a row for editing. */
export async function edit(page: Page, name: string, table = TASKS) {
  await row(page, name, table).getByRole("button", { name: "Edit" }).click();
  await expect(editing(page, table)).toHaveCount(1);
}

/** Waits for the next answer to a request of this method, from an action started after this is called. */
export const answer = (page: Page, method: string) =>
  page.waitForResponse((response) => response.request().method() === method && response.url().includes("/api/"));

/** A date and time a number of days from today in the bot's zone, Kyiv's, as a `datetime-local` field takes it. */
export function daysAhead(days: number, time: string): string {
  // en-CA spells a date YYYY-MM-DD; Kyiv's, whatever zone the tests run in.
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(Date.now() + days * 86_400_000);
  return `${day}T${time}`;
}

/**
 * Holds every request to `url` until the returned function is called. The gate
 * is shut before the route is in place, so releasing it before a request has
 * reached the route lets that request through too, rather than holding it.
 */
export async function hold(page: Page, url: string): Promise<() => void> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}
