// Folders group the tasks for whoever keeps them: a task is dragged from one to
// another by its number, the move sends the folder alone, shows at once and is
// offered back; a heading says what its folder holds and folds it away, and
// which are folded is remembered.

import {
  addTask,
  answer,
  daysAhead,
  expect,
  heading,
  newFolder,
  open,
  row,
  sectionOf,
  status,
  TASKS,
  test,
} from "./fixtures";
import type { Page } from "@playwright/test";

async function workAndHome(page: Page) {
  await open(page);
  await newFolder(page, "Work");
  await newFolder(page, "Home");
}

const handle = (page: Page, name: string) => row(page, name).locator(".handle");

test("a task is dragged by its number, and the rest of its row can still be selected", async ({ page }) => {
  await workAndHome(page);
  await addTask(page, "Alpha", 30, "Work");
  await expect(row(page, "Alpha")).not.toHaveAttribute("draggable", "true");
  await expect(handle(page, "Alpha")).toHaveAttribute("draggable", "true");

  const box = (await row(page, "Alpha").locator("td.name").boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("Alpha");
});

test("a move sends the folder alone and keeps what was changed elsewhere", async ({ page, user }) => {
  await workAndHome(page);
  await addTask(page, "Alpha", 30, "Work");
  user.change((data) => {
    data.tasks[0].duration = 90;
  });

  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  const moved = answer(page, "PUT");
  await handle(page, "Alpha").dragTo(heading(page, "Home"));
  expect((await moved).status()).toBe(200);

  expect(writes).toEqual(["PUT /api/tasks/1/folder"]);
  await expect(status(page)).toContainText("moved to “Home”");
  expect(await sectionOf(page, "Alpha")).toBe("Home");
  expect(user.task("Alpha")).toMatchObject({ folder_id: 2, duration: 90 });
});

test("Undo puts the folder back and nothing else", async ({ page, user }) => {
  await workAndHome(page);
  await addTask(page, "Slides", 60, "Work");
  await handle(page, "Slides").dragTo(heading(page, "Home"));
  await expect(status(page).getByRole("button", { name: "Undo" })).toBeVisible();
  user.change((data) => {
    data.tasks[0].duration = 50;
  });

  await status(page).getByRole("button", { name: "Undo" }).click();
  await expect(status(page)).toContainText("is back in “Work”");
  await expect(status(page).getByRole("button", { name: "Undo" })).toHaveCount(0);
  expect(await sectionOf(page, "Slides")).toBe("Work");
  expect(user.task("Slides")).toMatchObject({ folder_id: 1, duration: 50 });
});

test("a moved row goes at once, and back if the server refuses", async ({ page, user }) => {
  await workAndHome(page);
  await addTask(page, "Gamma", 30, "Work");
  await addTask(page, "Beta", 30);

  let release = () => {};
  await page.route("**/api/tasks/*/folder", async (route) => {
    await new Promise<void>((resolve) => (release = resolve));
    await route.continue();
  });
  await handle(page, "Gamma").dragTo(heading(page, "Home"));
  expect(await sectionOf(page, "Gamma")).toBe("Home");
  await expect(row(page, "Gamma")).toHaveClass(/saving/);
  // One write at a time: nothing else is dragged meanwhile.
  await expect(handle(page, "Beta")).toHaveAttribute("draggable", "false");
  release();
  await expect(status(page)).toContainText("moved to “Home”");
  expect(user.task("Gamma").folder_id).toBe(2);
  await page.unroute("**/api/tasks/*/folder");

  await page.route("**/api/tasks/*/folder", (route) =>
    route.fulfill({ status: 400, contentType: "application/json", body: '{"error": "Folder #9 does not exist."}' }),
  );
  await handle(page, "Beta").dragTo(heading(page, "Work"));
  await expect(status(page)).toContainText("Folder #9 does not exist.");
  expect(await sectionOf(page, "Beta")).toBe("No folder");
});

test("a notice with Undo stays while pointed at, and goes ten seconds after", async ({ page }) => {
  await page.clock.install();
  await page.clock.resume();
  await workAndHome(page);
  await addTask(page, "Beta", 30, "Home");

  await handle(page, "Beta").dragTo(heading(page, "Work"));
  await expect(status(page)).toContainText("moved to “Work”");
  await status(page).hover();
  await page.clock.fastForward(11_000);
  await expect(status(page)).toContainText("moved to “Work”");

  await page.mouse.move(5, 500);
  await page.clock.fastForward(9_000);
  await expect(status(page)).toContainText("moved to “Work”");
  await page.clock.fastForward(1_500);
  await expect(status(page)).toHaveText("");
});

test("two quick clicks on Add add one task", async ({ page, user }) => {
  await open(page);
  const added = answer(page, "POST");
  await page.locator(`${TASKS} tfoot .in-name`).fill("Delta");
  await page.locator(`${TASKS} tfoot input[type=number]`).first().fill("20");
  await page.locator(`${TASKS} tfoot button.primary`).dblclick();
  expect((await added).status()).toBe(201);
  await expect(row(page, "Delta")).toBeVisible();
  expect(user.read().tasks.map((task) => task.name)).toEqual(["Delta"]);
});

test("the folder dialog stays while the server has the name, and says why it was refused", async ({ page }) => {
  await open(page);
  await newFolder(page, "Work");

  let release = () => {};
  await page.route("**/api/folders", async (route) => {
    await new Promise<void>((resolve) => (release = resolve));
    await route.continue();
  });
  await page.getByRole("button", { name: "New folder" }).click();
  await page.locator("#folder-name").fill("Work");
  await page.locator("#folder-name").press("Enter");
  const cancel = page.locator("#folder-dialog").getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeDisabled();
  await expect(page.locator("#folder-name")).toHaveAttribute("readonly");
  await page.keyboard.press("Escape");
  await expect(page.locator("#folder-dialog")).toBeVisible();

  release();
  await expect(page.locator("#folder-refused")).toHaveText("There is already a folder named “Work”.");
  await expect(page.locator("#folder-dialog")).toBeVisible();
  await cancel.click();
  await expect(page.locator("#folder-dialog")).toBeHidden();
});

test("a heading says how much is left in its folder and whether a deadline is near", async ({ page }) => {
  await workAndHome(page);
  for (const [name, minutes, deadline] of [
    ["Report", 90, daysAhead(10, "18:00")],
    ["Slides", 60, daysAhead(1, "12:00")],
  ] as const) {
    await page.getByRole("button", { name: "Add a task to “Work”" }).click();
    await page.locator(`${TASKS} tfoot .in-name`).fill(name);
    await page.locator(`${TASKS} tfoot input[type=number]`).first().fill(String(minutes));
    await page.locator(`${TASKS} tfoot input[type=datetime-local]`).fill(deadline);
    await page.locator(`${TASKS} tfoot .in-name`).press("Enter");
    await expect(row(page, name)).toBeVisible();
  }
  await addTask(page, "Laundry", 45, "Home");

  await expect(heading(page, "Work").locator(".group-summary")).toContainText("2 h 30 min left");
  await expect(heading(page, "Work").locator(".badge.soon")).toHaveCount(1);
  await expect(heading(page, "Home").locator(".group-summary")).toContainText("45 min left");
  await expect(heading(page, "Home").locator(".badge.soon")).toHaveCount(0);
});

test("folded folders are remembered, by Fold all and by hand, and forgotten when deleted", async ({ page }) => {
  const foldAll = page.locator(".hint-row button", { hasText: /^(Fold all|Unfold all)$/ });
  const expanded = (name: string) => heading(page, name).locator(".group-toggle");
  await open(page);
  await expect(foldAll).toHaveCount(0);
  await newFolder(page, "Work");
  await newFolder(page, "Home");
  await addTask(page, "Report", 30, "Work");
  await addTask(page, "Laundry", 30, "Home");
  await addTask(page, "Loose", 30);

  await expect(foldAll).toHaveText("Fold all");
  await foldAll.click();
  for (const name of ["Work", "Home", "No folder"]) await expect(expanded(name)).toHaveAttribute("aria-expanded", "false");
  await expect(row(page, "Report")).toHaveCount(0);
  await page.reload();
  await expect(foldAll).toHaveText("Unfold all");
  await expect(expanded("Work")).toHaveAttribute("aria-expanded", "false");

  await foldAll.click();
  await expanded("Work").click();
  await page.reload();
  await expect(expanded("Work")).toHaveAttribute("aria-expanded", "false");
  await expect(expanded("Home")).toHaveAttribute("aria-expanded", "true");

  await heading(page, "Work").getByRole("button", { name: "Delete “Work”" }).click();
  await expect(heading(page, "Work")).toHaveCount(0);
  const kept = await page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([key]) => key.startsWith("olive.folded"))
      .map(([, value]) => value),
  );
  expect(kept.join("")).not.toContain("1");
});
