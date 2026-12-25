// A row being edited is a draft over the item it was typed over: saving sends
// what the user changed and that item, so a change made elsewhere meanwhile --
// from Discord, by the agent, in another tab -- is kept, and one to the same
// field is a conflict the row shows rather than one side quietly lost.

import type { Page } from "@playwright/test";
import {
  addTask,
  answer,
  BLOCKS,
  daysAhead,
  edit,
  editing,
  expect,
  newFolder,
  open,
  ROUTINES,
  row,
  test,
} from "./fixtures";

const numbers = (page: Page, table?: string) =>
  editing(page, table).locator("input[type=number]");
const duration = (page: Page) => numbers(page).nth(0);
const priority = (page: Page) => numbers(page).nth(1);

test("a field changed elsewhere while the row is open is kept", async ({ page, user }) => {
  await open(page);
  await addTask(page, "Alpha", 120);
  await edit(page, "Alpha");

  user.change((data) => {
    data.tasks[0].duration = 90;
  });
  const saved = answer(page, "PUT");
  await priority(page).fill("5");
  await priority(page).press("Enter");

  const response = await saved;
  expect(response.status()).toBe(200);
  expect(JSON.parse(response.request().postData()!).changes).toEqual({ priority: 5 });
  await expect(editing(page)).toHaveCount(0);
  expect(user.task("Alpha")).toMatchObject({ duration: 90, priority: 5 });
});

test("a field changed on both sides is a conflict the row shows, and saving again settles it", async ({ page, user }) => {
  await open(page);
  await addTask(page, "Alpha", 120);
  await edit(page, "Alpha");

  user.change((data) => {
    data.tasks[0].duration = 60;
    data.tasks[0].priority = 8;
  });
  let saved = answer(page, "PUT");
  await duration(page).fill("100");
  await duration(page).press("Enter");
  expect((await saved).status()).toBe(409);

  // The row stays, marked where it clashed, holding what was typed over the
  // rest as it is now.
  const clashed = editing(page).locator("td.clash");
  await expect(clashed).toHaveCount(1);
  await expect(clashed).toHaveAttribute("title", /Conflict/);
  await expect(duration(page)).toHaveValue("100");
  await expect(priority(page)).toHaveValue("8");
  expect(user.task("Alpha")).toMatchObject({ duration: 60, priority: 8 });

  saved = answer(page, "PUT");
  await duration(page).press("Enter");
  expect((await saved).status()).toBe(200);
  await expect(editing(page)).toHaveCount(0);
  expect(user.task("Alpha")).toMatchObject({ duration: 100, priority: 8 });
});

test("a listing read while editing carries what was typed onto the item as it is now", async ({ page, user }) => {
  await open(page);
  await addTask(page, "Alpha", 120);
  await edit(page, "Alpha");
  await editing(page).locator(".in-name").fill("Alpha renamed");

  user.change((data) => {
    data.tasks[0].priority = 9;
  });
  await addTask(page, "Beta", 30); // reads the listing again

  await expect(editing(page).locator(".in-name")).toHaveValue("Alpha renamed");
  await expect(priority(page)).toHaveValue("9");
  const saved = answer(page, "PUT");
  await editing(page).locator(".in-name").press("Enter");
  expect((await saved).status()).toBe(200);
  expect(user.task("Alpha renamed")).toMatchObject({ priority: 9 });
});

test("a row saved with nothing changed sends nothing", async ({ page }) => {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(`${request.method()} ${request.url()}`);
  });
  await open(page);
  await addTask(page, "Beta", 30);
  writes.length = 0;

  await edit(page, "Beta");
  await editing(page).locator(".in-name").press("Enter");
  await expect(editing(page)).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("a long task made from Discord keeps its shortest session the bot's when edited here", async ({ page, user }) => {
  user.change((data) => {
    data.tasks.push({
      id: 9,
      name: "From Discord",
      description: "",
      duration: 90,
      deadline: null,
      priority: 1,
      min_chunk_duration: null,
      max_chunk_duration: 45,
    });
  });
  await open(page);
  await edit(page, "From Discord");
  await editing(page).locator(".in-name").fill("From Discord, renamed");
  const saved = answer(page, "PUT");
  await editing(page).locator(".in-name").press("Enter");
  expect((await saved).status()).toBe(200);
  expect(user.task("From Discord, renamed")).toMatchObject({ min_chunk_duration: null, max_chunk_duration: 45 });
});

test("a routine and a time block are saved the same way", async ({ page, user }) => {
  await open(page);

  await page.getByRole("tab", { name: /Routines/ }).click();
  await page.locator(`${ROUTINES} tfoot .in-name`).fill("Run");
  await page.locator(`${ROUTINES} tfoot input[type=time]`).fill("07:00");
  await page.locator(`${ROUTINES} tfoot input[type=number]`).first().fill("30");
  await page.locator(`${ROUTINES} tfoot .in-name`).press("Enter");
  await edit(page, "Run", ROUTINES);
  await numbers(page, ROUTINES).first().fill("45");
  let saved = answer(page, "PUT");
  await editing(page, ROUTINES).locator(".in-name").press("Enter");
  expect(JSON.parse((await saved).request().postData()!).changes).toEqual({ duration: 45 });
  expect(user.read().routines![0]).toMatchObject({ name: "Run", type: "fixed", duration: 45, time: "07:00" });

  await page.getByRole("tab", { name: /Time blocks/ }).click();
  await page.locator(`${BLOCKS} tfoot .in-name`).fill("Dentist");
  await page.locator(`${BLOCKS} tfoot input[type=datetime-local]`).nth(0).fill(daysAhead(5, "14:00"));
  await page.locator(`${BLOCKS} tfoot input[type=datetime-local]`).nth(1).fill(daysAhead(5, "15:30"));
  await page.locator(`${BLOCKS} tfoot .in-name`).press("Enter");
  await edit(page, "Dentist", BLOCKS);
  await editing(page, BLOCKS).locator("select").first().selectOption("daily");
  saved = answer(page, "PUT");
  await editing(page, BLOCKS).locator(".in-name").press("Enter");
  expect((await saved).status()).toBe(200);
  expect(user.read().time_blocks![0]).toMatchObject({ name: "Dentist", repeat: "daily" });
});

test("a clash over a task another tab filed in a new folder keeps it in that folder", async ({ page, user }) => {
  await open(page);
  await newFolder(page, "Work");
  await addTask(page, "Beta", 30, "Work");
  await edit(page, "Beta");

  user.change((data) => {
    data.folders!.push({ id: 7, name: "Later" });
    data.last_folder_id = 7;
    Object.assign(data.tasks[0], { folder_id: 7, duration: 20 });
  });
  let saved = answer(page, "PUT");
  await duration(page).fill("45");
  await duration(page).press("Enter");
  expect((await saved).status()).toBe(409);
  await expect(editing(page).locator(".in-group")).toHaveValue("7");

  saved = answer(page, "PUT");
  await duration(page).press("Enter");
  expect((await saved).status()).toBe(200);
  expect(user.task("Beta")).toMatchObject({ folder_id: 7, duration: 45 });
});

test("a fixed routine's time edited while it was made flexible elsewhere marks both cells", async ({ page, user }) => {
  await open(page);
  await page.getByRole("tab", { name: /Routines/ }).click();
  await page.locator(`${ROUTINES} tfoot .in-name`).fill("Run");
  await page.locator(`${ROUTINES} tfoot input[type=time]`).fill("07:00");
  await page.locator(`${ROUTINES} tfoot input[type=number]`).first().fill("30");
  await page.locator(`${ROUTINES} tfoot .in-name`).press("Enter");
  await expect(row(page, "Run", ROUTINES)).toBeVisible();
  await edit(page, "Run", ROUTINES);

  user.change((data) => {
    Object.assign(data.routines![0], { type: "flexible", time: null, deadline_time: "10:00" });
  });
  const saved = answer(page, "PUT");
  await editing(page, ROUTINES).locator("input[type=time]").fill("09:00");
  await editing(page, ROUTINES).locator(".in-name").press("Enter");
  expect((await saved).status()).toBe(409);

  await expect(editing(page, ROUTINES).locator("td.clash .clash-now")).toHaveText([/Flexible/, /10:00/]);
  expect(user.read().routines![0]).toMatchObject({ type: "flexible", deadline_time: "10:00" });
});
