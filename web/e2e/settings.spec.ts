// The settings: a window over the page, each change made the moment it is
// chosen. Its Solver section is what /schedule_channel settings sets in
// Discord, kept on the server; its Page section is what the page's own
// buttons do, kept where they keep it, so the two always say the same.

import type { Page, Response, Route } from "@playwright/test";

import { addTask, edit, editing, expect, heading, newFolder, open, row, TASKS, test } from "./fixtures";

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

test.describe("the solver's settings, under strain", () => {
  const days = (page: Page) => settings(page).getByRole("spinbutton", { name: "Days planned ahead" });
  const stored = (page: Page) =>
    page.evaluate(() => fetch("/api/settings").then((answer) => answer.json())) as Promise<{
      solver: { planning_days: number; step_minutes: number };
    }>;

  test("a number is sent once, and keeps the focus while it is saved", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    const puts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT") puts.push(request.postData() ?? "");
    });
    await days(page).fill("21");
    await days(page).press("Enter");
    await expect(settings(page).getByRole("status")).toContainText("Days planned ahead set to 21.");
    await expect(days(page)).toBeFocused();
    expect(puts).toEqual(['{"planning_days":21}']);
  });

  test("a number left by closing the window is saved, and a refusal said on the page", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await days(page).fill("21");
    await settings(page).getByRole("button", { name: "Close the settings" }).click();
    await expect(settings(page)).toBeHidden();
    await expect(page.locator("#status")).toContainText("Days planned ahead set to 21.");
    expect((await stored(page)).solver.planning_days).toBe(21);

    await page.getByRole("button", { name: "Settings" }).click();
    await days(page).fill("90");
    await settings(page).getByRole("button", { name: "Close the settings" }).click();
    await expect(page.locator("#status")).toContainText("between 1 and 60");
    expect((await stored(page)).solver.planning_days).toBe(21);
  });

  test("changes are written in the order made, whatever answers first", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    // The first change is held on its way; any after it would go straight through.
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    await page.route("**/api/settings/solver", async (route) => {
      if (first) {
        first = false;
        await gate;
      }
      await route.continue();
    });
    await settings(page).getByRole("button", { name: "5 min", exact: true }).click();
    await settings(page).getByRole("button", { name: "15 min", exact: true }).click();
    await page.waitForTimeout(300);
    release();
    await expect(settings(page).getByRole("button", { name: "15 min", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect((await stored(page)).solver.step_minutes).toBe(15);
  });

  test("what goes wrong is said in the window, and a session ended asks to sign in", async ({ page }) => {
    await open(page);
    let fail = true;
    await page.route("**/api/settings", (route) => (fail ? route.fulfill({ status: 500, json: { error: "Broken." } }) : route.fallback()));
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(settings(page).getByRole("alert")).toContainText("could not be read");
    fail = false;
    await settings(page).getByRole("button", { name: "Try again" }).click();
    await expect(days(page)).toHaveValue("14");

    await page.route("**/api/settings/solver", (route) => route.fulfill({ status: 500, json: { error: "Broken." } }));
    await settings(page).getByRole("button", { name: "5 min", exact: true }).click();
    await expect(settings(page).getByRole("alert")).toContainText("Broken.");

    await page.unroute("**/api/settings/solver");
    await page.route("**/api/settings/solver", (route) => route.fulfill({ status: 401, json: { error: "Not signed in." } }));
    await days(page).fill("21");
    await days(page).press("Enter");
    await expect(page.getByRole("link", { name: "Sign in with Discord" })).toBeVisible();
  });

  test("another tab's change is read on coming back, and a number typed is sent even as shown", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(days(page)).toHaveValue("14");
    // Another tab sets 21.
    await page.evaluate(() =>
      fetch("/api/settings/solver", { method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"planning_days": 21}' }),
    );
    // Typed over, key by key, as a person types it.
    await days(page).fill("");
    await days(page).pressSequentially("14");
    await days(page).press("Enter");
    await expect.poll(async () => (await stored(page)).solver.planning_days).toBe(14);

    await page.evaluate(() =>
      fetch("/api/settings/solver", { method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"planning_days": 30}' }),
    );
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(days(page)).toHaveValue("30");
  });

  test("on a short window, what was changed stays in sight", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 380 });
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await days(page).fill("21");
    await days(page).press("Enter");
    const line = settings(page).getByRole("status");
    await expect(line).toContainText("set to 21");
    await expect(line).toBeInViewport();
    await expect(line.getByRole("button", { name: "Undo" })).toBeInViewport();
  });
});

test("a switch is named by its label alone, its hint what describes it", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Settings" }).click();
  await section(page, "Page");
  await expect(settings(page).getByRole("switch", { name: "Timer panel", exact: true })).toHaveAccessibleDescription(/Beside the calendar/);
});

// A solve with nothing in it, made at `computedAt`, which the bot's timer makes again in ten minutes.
const solved = (computedAt: string) => ({
  computed_at: computedAt,
  status: "OPTIMAL",
  solve_time: 0.1,
  planning_days: 3,
  items: [],
  skipped_task_ids: [],
  skipped_routines: [],
  update_seconds: 600,
  update_exact: true,
  after_changes: false,
  outdated: false,
});

// The answer to the schedule's read that a task's write sets going, not to one from before it.
function readAfterWrite(page: Page): Promise<{ outdated: boolean }> {
  return new Promise((resolve) => {
    let written = false;
    const onResponse = (response: Response) => {
      const method = response.request().method();
      if (method === "POST" && response.url().includes("/api/tasks")) written = true;
      else if (written && method === "GET" && response.url().endsWith("/api/schedule")) {
        page.off("response", onResponse);
        resolve(response.json());
      }
    };
    page.on("response", onResponse);
  });
}

test("the settings are read once for all the sections, as the page opens and on each opening", async ({ page }) => {
  const reads: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "GET" && request.url().endsWith("/api/settings")) reads.push(request.url());
  });
  await open(page);
  await expect.poll(() => reads.length).toBe(1);

  await page.getByRole("button", { name: "Settings" }).click();
  await section(page, "Solver");
  await expect(settings(page).getByRole("spinbutton", { name: "Days planned ahead" })).toBeVisible();
  await section(page, "Recalculation");
  await expect(settings(page).getByRole("switch", { name: "After changes" })).toBeVisible();
  expect(reads).toHaveLength(2);

  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect.poll(() => reads.length).toBe(3);
});

test.describe("when the schedule is recalculated", () => {
  const stored = (page: Page) =>
    page.evaluate(() => fetch("/api/settings").then((answer) => answer.json())) as Promise<{
      recalculation: { recalculate_on_change: boolean; recalculate_on_timer: boolean; recalculate_every_seconds: number };
    }>;
  const recalculate = (page: Page) => page.getByRole("button", { name: "Recalculate" });

  test("is kept on the server, by the rules Discord's command keeps", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await section(page, "Recalculation");
    const afterChanges = settings(page).getByRole("switch", { name: "After changes" });
    const onTimer = settings(page).getByRole("switch", { name: "On a timer" });
    const every = settings(page).getByRole("spinbutton", { name: "Every" });
    // What a user who chose nothing has: the timer, and nothing after changes.
    await expect(afterChanges).not.toBeChecked();
    await expect(onTimer).toBeChecked();
    await expect(every).toHaveValue("600");

    const schedule = page.waitForRequest((request) => request.url().endsWith("/api/schedule") && request.method() === "GET");
    await afterChanges.check();
    await expect(settings(page).getByRole("status")).toContainText("Recalculating after changes set to on.");
    await schedule;
    expect((await stored(page)).recalculation.recalculate_on_change).toBe(true);

    await every.fill("299");
    await every.blur();
    await expect(settings(page).getByRole("alert")).toContainText("every 300 to 86400 seconds");
    await expect(every).toHaveValue("600");

    await every.fill("900");
    await every.press("Enter");
    await expect(settings(page).getByRole("status")).toContainText("The timer set to 15 min.");
    expect((await stored(page)).recalculation.recalculate_every_seconds).toBe(900);

    await settings(page).getByRole("status").getByRole("button", { name: "Undo" }).click();
    await expect(settings(page).getByRole("status")).toContainText("The timer is back to 10 min.");
    await expect(every).toHaveValue("600");
  });

  test("off after changes, a change leaves the schedule marked until it is recalculated", async ({ page }) => {
    await open(page);
    await expect(recalculate(page)).not.toHaveClass(/stale/);

    await addTask(page, "Report", 30);
    await expect(page.locator("header.bar")).toContainText("your data changed since");
    await expect(recalculate(page)).toHaveClass(/stale/);

    await recalculate(page).click();
    await expect(page.locator("header.bar")).not.toContainText("your data changed since");
    await expect(recalculate(page)).not.toHaveClass(/stale/);
  });

  test("on after changes, a change is recalculated with nothing to press", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await section(page, "Recalculation");
    await settings(page).getByRole("switch", { name: "After changes" }).check();
    await expect(settings(page).getByRole("status")).toContainText("set to on");
    await page.keyboard.press("Escape");

    const read = readAfterWrite(page);
    await addTask(page, "Report", 30);
    // The read the task's write sets going, not one from before it: off after
    // changes, that one says it is out of date (the test above).
    expect((await read).outdated).toBe(false);
    await expect(page.locator("header.bar")).not.toContainText("your data changed since");
    await expect(recalculate(page)).not.toHaveClass(/stale/);
  });

  test("a change put back as it was leaves the schedule current", async ({ page }) => {
    await open(page);
    await addTask(page, "Report", 30);
    await recalculate(page).click();
    await expect(recalculate(page)).not.toHaveClass(/stale/);

    await edit(page, "Report");
    await editing(page).locator(".in-name").fill("Draft");
    await editing(page).locator(".in-name").press("Enter");
    await expect(page.locator("header.bar")).toContainText("your data changed since");

    await edit(page, "Draft");
    await editing(page).locator(".in-name").fill("Report");
    await editing(page).locator(".in-name").press("Enter");
    await expect(row(page, "Report")).toBeVisible();
    await expect(page.locator("header.bar")).not.toContainText("your data changed since");
  });

  test("the page reads the schedule again once the bot's timer has calculated it anew", async ({ page }) => {
    await page.clock.install();
    await page.clock.resume();
    // A solve made as the page opens, which the bot's timer makes again in ten minutes.
    const solvedAt = new Date().toISOString();
    let reads = 0;
    await page.route("**/api/schedule", (route) => {
      reads += 1;
      return route.fulfill({ json: solved(solvedAt) });
    });
    await open(page);
    await expect.poll(() => reads).toBe(1);

    // Nothing is read before it is due: no poll.
    await page.clock.fastForward(590_000);
    expect(reads).toBe(1);

    await page.clock.fastForward(20_000);
    await expect.poll(() => reads).toBe(2);
  });

  test("a timed read that failed is tried again once the bot's timer comes round anew", async ({ page }) => {
    await page.clock.install();
    await page.clock.resume();
    const solvedAt = new Date().toISOString();
    let reads = 0;
    await page.route("**/api/schedule", (route) => {
      reads += 1;
      // The timer's solve ran out of time: the bot keeps the error, and counts from it.
      if (reads === 2) {
        return route.fulfill({ status: 503, contentType: "application/json", body: '{"error": "Out of time."}' });
      }
      return route.fulfill({ json: solved(solvedAt) });
    });
    await open(page);
    await expect.poll(() => reads).toBe(1);

    await page.clock.fastForward(610_000);
    await expect.poll(() => reads).toBe(2);
    // Read again, not given up on -- and counted from the failure, as the
    // bot's timer is, rather than from the solve before it, long due by now.
    await page.clock.fastForward(590_000);
    // A read set going would reach the route within this, in real time.
    await page.waitForTimeout(500);
    expect(reads).toBe(2);
    await page.clock.fastForward(20_000);
    await expect.poll(() => reads).toBe(3);
  });

  test("the header says when the schedule is calculated again, and about how often", async ({ page }) => {
    await page.route("**/api/schedule", (route) =>
      route.fulfill({ json: { ...solved(new Date().toISOString()), update_seconds: 450, update_exact: false, after_changes: true } }),
    );
    await open(page);
    await expect(page.locator("header.bar")).toContainText("recalculated after each change and about every 7 min 30 s");
  });

  test("an empty schedule the data moved on from does not ask for a first task", async ({ page }) => {
    await page.route("**/api/schedule", (route) =>
      route.fulfill({ json: { ...solved(new Date().toISOString()), status: "NO_DATA", outdated: true } }),
    );
    await open(page);
    await expect(page.locator(".calendar-notes")).toContainText("Nothing was planned when your schedule was last calculated.");
    await expect(page.locator(".calendar-notes")).not.toContainText("add a task");
  });

  test("Recalculate says why it stands out, and nothing of the kind while it calculates", async ({ page }) => {
    await open(page);
    await addTask(page, "Report", 30);
    await expect(recalculate(page)).toHaveAttribute("title", /Your data changed after this calculation/);

    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/api/schedule/recalculate", async (route) => {
      await answered;
      await route.continue();
    });
    await recalculate(page).click();
    const calculating = page.getByRole("button", { name: "Calculating…" });
    await expect(calculating).not.toHaveAttribute("title");
    answer();
    await expect(recalculate(page)).toHaveAttribute("title", "Recalculate");
  });

  test("a switch flipped twice shows the last flip while the first is answered", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await section(page, "Recalculation");
    const afterChanges = settings(page).getByRole("switch", { name: "After changes" });
    const held: Route[] = [];
    await page.route("**/api/settings/recalculation", (route) => {
      held.push(route);
    });

    await afterChanges.click();
    await afterChanges.click();
    await expect.poll(() => held.length).toBe(1);
    await expect(afterChanges).not.toBeChecked();

    // The first answered, the server holds "on" while "off" is still on its way.
    await held[0].continue();
    await expect.poll(() => held.length).toBe(2);
    await expect(afterChanges).not.toBeChecked();

    await held[1].continue();
    await expect(settings(page).getByRole("status")).toContainText("set to off");
    await expect(afterChanges).not.toBeChecked();
    expect((await stored(page)).recalculation.recalculate_on_change).toBe(false);
  });

  test("a read of the settings sent before a change but answered after it does not undo it on the page", async ({
    page,
  }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await section(page, "Recalculation");
    const afterChanges = settings(page).getByRole("switch", { name: "After changes" });
    await expect(afterChanges).not.toBeChecked();
    await page.keyboard.press("Escape");

    // Opened again, it reads them again -- and that read is answered last.
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/settings", async (route) => {
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Settings" }).click();
    await afterChanges.click();
    await expect(settings(page).getByRole("status")).toContainText("set to on");

    const landed = page.waitForEvent("requestfinished", (request) => request.url().endsWith("/api/settings"));
    release();
    await landed;
    await expect(afterChanges).toBeChecked();
    expect((await stored(page)).recalculation.recalculate_on_change).toBe(true);
  });

  test("a change crossing the opening's read loses neither what that read brings nor what is said of it", async ({ page }) => {
    await open(page);
    // Changed from Discord while the page was open.
    await page.evaluate(() =>
      fetch("/api/settings/solver", { method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"planning_days": 9}' }),
    );
    for (const refused of [false, true]) {
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      let reads = 0;
      await page.route("**/api/settings", async (route) => {
        reads += 1;
        const response = await route.fetch();
        if (reads === 1) await released;
        await route.fulfill({ response });
      });
      if (refused) {
        await page.route("**/api/settings/recalculation", (route) => route.fulfill({ status: 500, json: { error: "Broken." } }));
      }
      await page.getByRole("button", { name: "Settings" }).click();
      await section(page, "Recalculation");
      await settings(page).getByRole("switch", { name: "After changes" }).click();
      const said = refused ? settings(page).getByRole("alert") : settings(page).getByRole("status");
      await expect(said).toContainText(refused ? "Broken." : "set to on");

      const again = page.waitForResponse((response) => response.url().endsWith("/api/settings") && reads === 2);
      release();
      await (await again).finished();
      await page.waitForTimeout(300);
      await expect(said).toContainText(refused ? "Broken." : "set to on");
      await expect(settings(page).getByRole("switch", { name: "After changes" })).toBeChecked();
      await section(page, "Solver");
      await expect(settings(page).getByRole("spinbutton", { name: "Days planned ahead" })).toHaveValue("9");
      expect(reads).toBe(2);
      await page.keyboard.press("Escape");
      await page.unroute("**/api/settings");
    }
  });

  test("a read that failed with the window closed is not said when it is opened", async ({ page }) => {
    await open(page);
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    let reads = 0;
    await page.route("**/api/settings", async (route) => {
      reads += 1;
      if (reads === 1) return route.fulfill({ status: 502, json: { error: "Down." } });
      await held;
      return route.fallback();
    });
    const failed = page.waitForResponse((response) => response.url().endsWith("/api/settings"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await (await failed).finished();
    await page.waitForTimeout(300);
    await page.getByRole("button", { name: "Settings" }).click();
    await section(page, "Recalculation");
    await expect(settings(page).getByRole("switch", { name: "After changes" })).toBeVisible();
    await expect.poll(() => reads).toBe(2);
    await expect(settings(page).getByRole("alert")).toHaveCount(0);
    answer();
  });

  test("settings that could not be read again offer to try again", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await section(page, "Recalculation");
    await page.keyboard.press("Escape");

    await page.route("**/api/settings", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: '{"error": "Down."}' }),
    );
    await page.getByRole("button", { name: "Settings" }).click();
    const alert = settings(page).getByRole("alert");
    await expect(alert).toContainText("The settings could not be read");

    await page.unroute("**/api/settings");
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(settings(page).getByRole("alert")).toHaveCount(0);
  });

  test("a switch the server refuses goes back to what it was", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Settings" }).click();
    await section(page, "Recalculation");
    const onTimer = settings(page).getByRole("switch", { name: "On a timer" });
    await page.route("**/api/settings/recalculation", (route) =>
      route.fulfill({ status: 400, contentType: "application/json", body: '{"error": "Not now."}' }),
    );

    await onTimer.click();

    await expect(settings(page).getByRole("alert")).toContainText("Not now.");
    await expect(onTimer).toBeChecked();
  });

  test("off on a timer, a schedule not calculated since the start says how to calculate it", async ({ page }) => {
    await open(page);
    await page.evaluate(() =>
      fetch("/api/settings/recalculation", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: '{"recalculate_on_timer": false}',
      }),
    );
    // As the bot would after a restart: no schedule calculated, and its timer off.
    await page.request.post("/__test__/restart");
    await page.reload();

    await expect(page.locator("header.bar")).toContainText("Not calculated since the bot started");
    await expect(page.locator(".calendar-empty")).toContainText("Press Recalculate to calculate it.");
    await expect(recalculate(page)).toHaveClass(/stale/);

    await recalculate(page).click();
    await expect(page.locator("header.bar")).not.toContainText("Not calculated");
    await expect(page.locator(".calendar-empty")).toContainText("Nothing is planned");
  });
});
