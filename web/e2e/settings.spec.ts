// The settings: a window over the page, each change made the moment it is
// chosen. Its Solver section is what /schedule_channel settings sets in
// Discord, kept on the server; its Page section is what the page's own
// buttons do, kept where they keep it, so the two always say the same.

import type { Page } from "@playwright/test";

import { expect, heading, newFolder, open, row, TASKS, test, addTask } from "./fixtures";

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
const section = (page: Page, name: string) =>
  settings(page).getByRole("navigation", { name: "Sections of the settings" }).getByRole("button", { name }).click();
const toolbarDays = (page: Page, label: string) =>
  page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: label, exact: true });

test("the settings say what the page's buttons do, and change it the moment they are set", async ({ page }) => {
  await open(page);
  await newFolder(page, "Work");
  await addTask(page, "Report", 30, "Work");

  await page.getByRole("button", { name: "Settings" }).click();
  await expect(settings(page)).toBeVisible();
  await section(page, "Page");

  // Folders: off lists the tasks flat; the page's button says so too.
  await settings(page).getByRole("switch", { name: "Tasks by folder" }).uncheck();
  await expect(heading(page, "Work")).toHaveCount(0);
  await expect(row(page, "Report")).toBeVisible();
  await expect(page.getByRole("button", { name: "Show folders" })).toBeVisible();

  // Days: the calendar's toolbar follows, and the settings follow the toolbar.
  await settings(page).getByRole("group", { name: "Days in the calendar" }).getByRole("button", { name: "Day", exact: true }).click();
  await expect(toolbarDays(page, "Day")).toHaveAttribute("aria-pressed", "true");

  await settings(page).getByRole("switch", { name: "Calendar scrolls inside itself" }).uncheck();
  await settings(page).getByRole("switch", { name: "Timer panel" }).uncheck();
  await page.keyboard.press("Escape");
  await expect(settings(page)).toBeHidden();
  // The focus is back on the button that opened them.
  await expect(page.getByRole("button", { name: "Settings" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Scroll" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("complementary", { name: "Timer" })).toHaveCount(0);

  await toolbarDays(page, "7 days").click();
  await page.getByRole("button", { name: "Show folders" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await section(page, "Page");
  await expect(settings(page).getByRole("group", { name: "Days in the calendar" }).getByRole("button", { name: "7 days", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(settings(page).getByRole("switch", { name: "Tasks by folder" })).toBeChecked();
  await expect(settings(page).getByRole("switch", { name: "Timer panel" })).not.toBeChecked();

  // Kept where the buttons keep it: a reload opens the page as it was left.
  await page.reload();
  await expect(page.locator(`${TASKS} tfoot .in-name`)).toBeVisible();
  await expect(toolbarDays(page, "7 days")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Scroll" })).toHaveAttribute("aria-pressed", "false");
});

test("the settings take most of a wide screen and all of a phone's", async ({ page, browser, context }) => {
  await open(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Settings" }).click();
  const wide = (await settings(page).boundingBox())!;
  expect(wide.width).toBeGreaterThan(1100);
  expect(wide.height).toBeGreaterThan(700);
  expect(wide.x).toBeGreaterThan(0);

  const phone = await browser.newContext({ timezoneId: "Europe/Kyiv", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await phone.addCookies(await context.cookies());
  const small = await phone.newPage();
  await open(small);
  await small.getByRole("button", { name: "Settings" }).click();
  const all = (await settings(small).boundingBox())!;
  expect([all.x, all.y, all.width, all.height]).toEqual([0, 0, 390, 844]);
  await small.getByRole("button", { name: "Close the settings" }).click();
  await expect(settings(small)).toBeHidden();
  await phone.close();
});

test("the solver's settings are kept on the server, by the rules Discord's command keeps", async ({ page, context }) => {
  await open(page);
  await page.getByRole("button", { name: "Settings" }).click();
  const days = settings(page).getByRole("spinbutton", { name: "Days planned ahead" });
  await expect(days).toHaveValue("14");

  // Set once typed and Enter pressed, and the calendar asks for the schedule again.
  const schedule = page.waitForRequest((request) => request.url().endsWith("/api/schedule") && request.method() === "GET");
  await days.fill("21");
  await days.press("Enter");
  await expect(settings(page).getByRole("status")).toContainText("Days planned ahead set to 21.");
  await schedule;
  const stored = await page.evaluate(() => fetch("/api/settings").then((answer) => answer.json()));
  expect(stored.solver.planning_days).toBe(21);

  // What it may not be is refused, said under it, and the field shows what is set.
  await days.fill("0");
  await days.blur();
  await expect(settings(page).getByRole("alert")).toContainText("between 1 and 60");
  await expect(days).toHaveValue("21");

  // Escape in a field takes back what was typed, not the window.
  await days.fill("30");
  await days.press("Escape");
  await expect(days).toHaveValue("21");
  await expect(settings(page)).toBeVisible();

  await settings(page).getByRole("button", { name: "5 min", exact: true }).click();
  await expect(settings(page).getByRole("button", { name: "5 min", exact: true })).toHaveAttribute("aria-pressed", "true");

  // Every page the user opens shows the same: it is the user's, not the browser's.
  const elsewhere = await context.browser()!.newContext({ timezoneId: "Europe/Kyiv" });
  await elsewhere.addCookies(await context.cookies());
  const other = await elsewhere.newPage();
  await open(other);
  await other.getByRole("button", { name: "Settings" }).click();
  await expect(settings(other).getByRole("spinbutton", { name: "Days planned ahead" })).toHaveValue("21");
  await expect(settings(other).getByRole("button", { name: "5 min", exact: true })).toHaveAttribute("aria-pressed", "true");
  await elsewhere.close();

  // Undo puts back the last change.
  await settings(page).getByRole("status").getByRole("button", { name: "Undo" }).click();
  await expect(settings(page).getByRole("status")).toContainText("The time step is back to 1.");
  await expect(settings(page).getByRole("button", { name: "1 min", exact: true })).toHaveAttribute("aria-pressed", "true");
});
