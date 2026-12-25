// Pointing at a row of a table -- or at a folder's heading, and so at what is
// in it -- picks its entries out in the calendar and dims the rest, by the
// mouse or by the focus; pointing at an entry in the calendar picks out its
// row, and its other sessions. The test server never solves, so the schedule the
// calendar draws is handed to the page here.

import type { Page } from "@playwright/test";

import { BLOCKS, daysAhead, editing, expect, heading, open, row, ROUTINES, test, type User } from "./fixtures";

const entry = (page: Page, name: string) => page.locator(".calendar .entry").filter({ hasText: name });
const calendar = (page: Page) => page.locator(".calendar");
// The veil over the days that dims what is not picked out.
const veil = (page: Page) => page.locator(".calendar-dim");

async function planned(page: Page, user: User) {
  user.change((data) => {
    data.folders = [{ id: 1, name: "Work" }];
    data.tasks = [
      { id: 1, name: "Report", duration: 90, folder_id: 1 },
      { id: 2, name: "Read", duration: 30, folder_id: 1 },
      { id: 3, name: "Walk", duration: 30 },
      { id: 4, name: "Someday", duration: 30 },
    ] as typeof data.tasks;
    data.routines = [{ id: 1, name: "Gym", type: "fixed", repeat: "daily", duration: 60, time: "08:00" }] as typeof data.routines;
    data.time_blocks = [
      { id: 1, name: "Sleep", start: daysAhead(0, "23:00:00"), end: daysAhead(1, "07:00:00"), repeat: "daily" },
    ];
  });
  // Someday did not fit: pointing at it has nothing to pick out.
  let items = [
    item("fixed_routine", 1, "Gym", "08:00", "09:00"),
    item("task", 1, "Report", "10:00", "10:45", 1, 2),
    item("task", 1, "Report", "11:00", "11:45", 2, 2),
    item("task", 2, "Read", "12:00", "12:30"),
    item("task", 3, "Walk", "13:00", "13:30"),
    // Outside the hours the tasks and routines take, so not drawn.
    { type: "time_block", id: 1, name: "Sleep", start: at("23:00"), end: daysAhead(1, "07:00:00+02:00"), session: 1, sessions: 1 },
  ];
  await page.route("**/api/schedule", (route) =>
    route.fulfill({
      json: {
        computed_at: daysAhead(0, "07:00:00+02:00"),
        status: "OPTIMAL",
        solve_time: 0.1,
        planning_days: 3,
        items,
        skipped_task_ids: [4],
        skipped_routines: [],
        update_seconds: null,
        update_exact: true,
        after_changes: false,
      },
    }),
  );
  await open(page);
  await expect(entry(page, "Walk")).toBeVisible();
  // A new solve, read as the page reads one on coming back to its tab.
  return async (next: (typeof items)[number][]) => {
    items = next;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  };
}

const at = (time: string) => daysAhead(0, `${time}:00+02:00`);
const item = (type: string, id: number, name: string, from: string, to: string, session = 1, sessions = 1) => ({
  type, id, name, start: at(from), end: at(to), session, sessions,
});

test("pointing at a task picks out its sessions in the calendar and dims the rest", async ({ page, user }) => {
  await planned(page, user);
  await row(page, "Report").hover();
  await expect(calendar(page)).toHaveClass(/pointing/);
  await expect(entry(page, "Report")).toHaveCount(2);
  for (const session of await entry(page, "Report").all()) await expect(session).toHaveClass(/pointed/);
  await expect(entry(page, "Read")).not.toHaveClass(/pointed/);
  await expect(veil(page)).toHaveCSS("opacity", "1");

  // A folder's heading: everything in it.
  await heading(page, "Work").hover();
  await expect(entry(page, "Read")).toHaveClass(/pointed/);
  await expect(entry(page, "Report").first()).toHaveClass(/pointed/);
  await expect(entry(page, "Walk")).not.toHaveClass(/pointed/);

  // Pointing away, or at what the calendar does not show, picks out nothing and dims nothing.
  await row(page, "Someday").hover();
  await expect(calendar(page)).not.toHaveClass(/pointing/);
  await expect(veil(page)).toHaveCSS("opacity", "0");
  await row(page, "Walk").hover();
  await expect(entry(page, "Walk")).toHaveClass(/pointed/);
  await page.mouse.move(5, 5);
  await expect(calendar(page)).not.toHaveClass(/pointing/);
});

test("the focus in a row points at it as the mouse does", async ({ page, user }) => {
  await planned(page, user);
  await row(page, "Read").getByRole("button", { name: "Edit" }).focus();
  await expect(entry(page, "Read")).toHaveClass(/pointed/);
  // Within the row is still the row.
  await page.keyboard.press("Tab");
  await expect(entry(page, "Read")).toHaveClass(/pointed/);
  await page.getByRole("searchbox", { name: "Search tasks and folders" }).focus();
  await expect(calendar(page)).not.toHaveClass(/pointing/);
});

test("a routine's row picks out the routine, not a task of the same number", async ({ page, user }) => {
  await planned(page, user);
  await page.getByRole("tab", { name: /Routines/ }).click();
  await row(page, "Gym", ROUTINES).hover();
  await expect(entry(page, "Gym")).toHaveClass(/pointed/);
  await expect(entry(page, "Report").first()).not.toHaveClass(/pointed/);
});

test("pointing at an entry in the calendar picks out its row, and its other sessions", async ({ page, user }) => {
  await planned(page, user);
  await entry(page, "Report").first().hover();
  await expect(row(page, "Report")).toHaveClass(/pointed/);
  await expect(row(page, "Read")).not.toHaveClass(/pointed/);
  await expect(entry(page, "Report").last()).toHaveClass(/pointed/);
  await expect(veil(page)).toHaveCSS("opacity", "1");

  // A routine's entry is no task's, whatever its number.
  await entry(page, "Gym").hover();
  await expect(row(page, "Report")).not.toHaveClass(/pointed/);

  await page.mouse.move(5, 5);
  await expect(page.locator("tr.pointed")).toHaveCount(0);
  await expect(calendar(page)).not.toHaveClass(/pointing/);
});

test("folded away, a folder's heading stands for the row pointed at in the calendar", async ({ page, user }) => {
  await planned(page, user);
  // Unfolded, the row is there to pick out, and the heading is not marked too.
  await entry(page, "Read").hover();
  await expect(row(page, "Read")).toHaveClass(/pointed/);
  await expect(heading(page, "Work")).not.toHaveClass(/pointed/);
  await heading(page, "Work").locator(".group-toggle").click();
  await expect(row(page, "Read")).toHaveCount(0);
  await entry(page, "Read").hover();
  await expect(heading(page, "Work")).toHaveClass(/pointed/);
  await entry(page, "Walk").hover();
  await expect(heading(page, "Work")).not.toHaveClass(/pointed/);
  await expect(row(page, "Walk")).toHaveClass(/pointed/);
});

test("a row pointed at in its own table is not marked as one pointed at from the calendar", async ({ page, user }) => {
  await planned(page, user);
  await row(page, "Report").hover();
  await expect(entry(page, "Report").first()).toHaveClass(/pointed/);
  await expect(page.locator("tr.pointed")).toHaveCount(0);
});

test("a time block outside the hours shown is pointing at nothing, and dims nothing", async ({ page, user }) => {
  await planned(page, user);
  await expect(entry(page, "Sleep")).toHaveCount(0);
  await page.getByRole("tab", { name: /Time blocks/ }).click();
  await row(page, "Sleep", BLOCKS).hover();
  await expect(calendar(page)).not.toHaveClass(/pointing/);
  await expect(veil(page)).toHaveCSS("opacity", "0");
});

test("a row edited from the keyboard points as it is edited, and lets go once it closes", async ({ page, user }) => {
  await planned(page, user);
  await row(page, "Read").getByRole("button", { name: "Edit" }).focus();
  await page.keyboard.press("Enter");
  await expect(editing(page)).toHaveCount(1);
  await expect(entry(page, "Read")).toHaveClass(/pointed/);
  // Closed with the focus in it: the focus is on the page, pointing at nothing.
  await page.keyboard.press("Escape");
  await expect(editing(page)).toHaveCount(0);
  await expect(calendar(page)).not.toHaveClass(/pointing/);

  // Its entry pointed at in the calendar marks the row being edited.
  await row(page, "Read").dblclick();
  await expect(editing(page)).toHaveCount(1);
  await entry(page, "Read").hover();
  await expect(editing(page)).toHaveClass(/pointed/);
});

test("a folder deleted from its heading, the focus with it, leaves nothing picked out", async ({ page, user }) => {
  await planned(page, user);
  await heading(page, "Work").getByRole("button", { name: "Delete “Work”" }).focus();
  await expect(entry(page, "Read")).toHaveClass(/pointed/);
  await page.keyboard.press("Enter");
  await expect(heading(page, "Work")).toHaveCount(0);
  await expect(calendar(page)).not.toHaveClass(/pointing/);
});

test("the mouse leaving a row points back at where the focus is", async ({ page, user }) => {
  await planned(page, user);
  await row(page, "Read").getByRole("button", { name: "Edit" }).focus();
  await row(page, "Walk").hover();
  await expect(entry(page, "Walk")).toHaveClass(/pointed/);
  await page.mouse.move(5, 5);
  await expect(entry(page, "Read")).toHaveClass(/pointed/);
  await expect(entry(page, "Walk")).not.toHaveClass(/pointed/);
});

test("under a search, a folder's heading points at what it lists", async ({ page, user }) => {
  await planned(page, user);
  await page.getByRole("searchbox", { name: "Search tasks and folders" }).fill("Report");
  await heading(page, "Work").hover();
  await expect(entry(page, "Report").first()).toHaveClass(/pointed/);
  await expect(entry(page, "Read")).not.toHaveClass(/pointed/);
});

test("an entry gone from under a still pointer lets go of its row, and one put in its place is pointed at", async ({ page, user }) => {
  const replan = await planned(page, user);
  await entry(page, "Walk").hover();
  await expect(row(page, "Walk")).toHaveClass(/pointed/);

  // Read now where Walk was: the pointer is over Read.
  await replan([item("task", 1, "Report", "10:00", "10:45"), item("task", 2, "Read", "13:00", "13:30")]);
  await expect(entry(page, "Walk")).toHaveCount(0);
  await expect(row(page, "Walk")).not.toHaveClass(/pointed/);
  await page.mouse.move(...(await centre(entry(page, "Read"))));
  await expect(row(page, "Read")).toHaveClass(/pointed/);

  // And nothing planned at all, no calendar drawn: nothing marked.
  await replan([]);
  await expect(page.locator(".calendar-empty")).toBeVisible();
  await expect(page.locator("tr.pointed")).toHaveCount(0);
});

async function centre(locator: ReturnType<Page["locator"]>): Promise<[number, number]> {
  const box = (await locator.boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2];
}

test.describe("turned off in the settings", () => {
  const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
  const highlight = (page: Page) => settings(page).getByRole("switch", { name: "Highlight what you point at" });
  async function openPageSettings(page: Page) {
    await page.getByRole("button", { name: "Settings" }).click();
    await settings(page).getByRole("button", { name: "Page", exact: true }).click();
    await expect(highlight(page)).toBeVisible();
  }
  // Set in another tab, and read here on coming back to this one. That it was
  // applied shows nowhere on the page, so it is given a moment to be.
  async function elsewhere(page: Page, on: boolean) {
    const read = page.waitForResponse((response) => response.url().endsWith("/api/settings"));
    await page.evaluate(async (value) => {
      await fetch("/api/settings/page", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ highlight_pointed: value }),
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, on);
    await (await read).finished();
    await page.waitForTimeout(300);
  }
  const pointsAtNothing = async (page: Page) => {
    await row(page, "Report").hover();
    await expect(row(page, "Report")).toBeVisible();
    await expect(calendar(page)).not.toHaveClass(/pointing/);
    await row(page, "Read").getByRole("button", { name: "Edit" }).focus();
    await expect(calendar(page)).not.toHaveClass(/pointing/);
    await entry(page, "Walk").hover();
    await expect(row(page, "Walk")).not.toHaveClass(/pointed/);
    await expect(entry(page, "Walk")).not.toHaveClass(/pointed/);
  };

  test("nothing is picked out either way, in any browser of the user's, until it is on again", async ({ page, user }) => {
    await planned(page, user);
    await openPageSettings(page);
    await highlight(page).uncheck();
    await expect(settings(page).getByRole("status")).toContainText("Highlighting set to off.");
    await page.keyboard.press("Escape");
    await pointsAtNothing(page);

    // Kept with the schedule, not in this browser, and read with the window closed.
    expect(await page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.includes("highlight")))).toEqual([]);
    const read = page.waitForResponse((response) => response.url().endsWith("/api/settings"));
    await page.reload();
    await read;
    await expect(entry(page, "Walk")).toBeVisible();
    await pointsAtNothing(page);

    await openPageSettings(page);
    await expect(highlight(page)).not.toBeChecked();
    await highlight(page).check();
    await page.keyboard.press("Escape");
    await row(page, "Report").hover();
    await expect(entry(page, "Report").first()).toHaveClass(/pointed/);
    await entry(page, "Walk").hover();
    await expect(row(page, "Walk")).toHaveClass(/pointed/);
  });

  test("refused, it goes back to what it was; turned off elsewhere, it lets go of what is pointed at", async ({ page, user }) => {
    await planned(page, user);
    await openPageSettings(page);
    await page.route("**/api/settings/page", (route) => route.fulfill({ status: 500, json: { error: "Broken." } }));
    await highlight(page).click();
    await expect(settings(page).getByRole("alert")).toContainText("Broken.");
    await expect(highlight(page)).toBeChecked();
    await page.unroute("**/api/settings/page");
    await page.keyboard.press("Escape");

    await row(page, "Report").hover();
    await expect(calendar(page)).toHaveClass(/pointing/);
    await elsewhere(page, false);
    await expect(calendar(page)).not.toHaveClass(/pointing/);
    // On again under a still pointer, what was pointed at before is not picked out anew.
    await elsewhere(page, true);
    await expect(calendar(page)).not.toHaveClass(/pointing/);
    await row(page, "Read").hover();
    await expect(entry(page, "Read")).toHaveClass(/pointed/);
  });

  test("turned off with no calendar drawn, what was pointed at is let go of all the same", async ({ page, user }) => {
    const solve = await planned(page, user);
    await solve([]);
    await expect(entry(page, "Walk")).toHaveCount(0);
    await row(page, "Read").hover();
    await elsewhere(page, false);
    await page.mouse.move(0, 0);
    await solve([item("task", 2, "Read", "12:00", "12:30"), item("task", 3, "Walk", "13:00", "13:30")]);
    await expect(entry(page, "Walk")).toBeVisible();
    await elsewhere(page, true);
    await expect(calendar(page)).not.toHaveClass(/pointing/);
  });

  test("the focus moved while it was off is not taken for where it was", async ({ page, user }) => {
    await planned(page, user);
    await row(page, "Read").getByRole("button", { name: "Edit" }).focus();
    await expect(entry(page, "Read")).toHaveClass(/pointed/);
    await elsewhere(page, false);
    await row(page, "Report").getByRole("button", { name: "Edit" }).focus();
    await elsewhere(page, true);
    await row(page, "Walk").hover();
    await expect(entry(page, "Walk")).toHaveClass(/pointed/);
    await page.mouse.move(0, 0);
    await expect(entry(page, "Walk")).not.toHaveClass(/pointed/);
    await expect(entry(page, "Read")).not.toHaveClass(/pointed/);
  });
});
