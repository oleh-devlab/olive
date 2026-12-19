// The settings: a window over the page, each change made the moment it is
// chosen. What it holds so far is what the page's own buttons do, kept where
// they keep it, so the two always say the same.

import type { Page } from "@playwright/test";

import { expect, heading, newFolder, open, row, TASKS, test, addTask } from "./fixtures";

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
const toolbarDays = (page: Page, label: string) =>
  page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: label, exact: true });

test("the settings say what the page's buttons do, and change it the moment they are set", async ({ page }) => {
  await open(page);
  await newFolder(page, "Work");
  await addTask(page, "Report", 30, "Work");

  await page.getByRole("button", { name: "Settings" }).click();
  await expect(settings(page)).toBeVisible();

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
