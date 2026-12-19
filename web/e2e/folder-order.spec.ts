// The folders are put in the user's order by dragging their headings, or from
// the keyboard with the arrows on a heading's handle. The order is kept on the
// server with the user's folders, so every page they open, on any computer,
// lists them so; a move is undone from its notice, and a refused one goes back.

import type { Page } from "@playwright/test";

import { addTask, expect, heading, newFolder, open, status, TASKS, test } from "./fixtures";

/** The folders' names, in the order their headings are shown. */
const shown = (page: Page) =>
  page.locator(`${TASKS} .group-toggle`).evaluateAll((toggles) =>
    toggles.map((toggle) =>
      [...toggle.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent)
        .join(""),
    ),
  );

const grip = (page: Page, name: string) => heading(page, name).locator(".group-handle");
const section = (page: Page, name: string) => heading(page, name).locator("xpath=..");

async function threeFolders(page: Page) {
  await open(page);
  for (const name of ["Work", "Home", "Garden"]) await newFolder(page, name);
  await expect.poll(() => shown(page)).toEqual(["Work", "Home", "Garden"]);
}

test("a folder dragged onto the top of another goes above it, onto its bottom below it", async ({ page, user }) => {
  await threeFolders(page);
  await addTask(page, "Report", 30, "Work");

  await grip(page, "Garden").dragTo(heading(page, "Work"), { targetPosition: { x: 60, y: 2 } });
  await expect(status(page)).toContainText("Folder “Garden” moved.");
  await expect.poll(() => shown(page)).toEqual(["Garden", "Work", "Home"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["Garden", "Work", "Home"]);

  // Below Work, which is taller with its task in it.
  const box = (await section(page, "Work").boundingBox())!;
  await grip(page, "Garden").dragTo(section(page, "Work"), { targetPosition: { x: 60, y: box.height - 3 } });
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden", "Home"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["Work", "Garden", "Home"]);
});

test("the order is the user's, on every page and computer they open", async ({ page, browser, context }) => {
  await threeFolders(page);
  await grip(page, "Home").dragTo(heading(page, "Work"), { targetPosition: { x: 60, y: 2 } });
  await expect.poll(() => shown(page)).toEqual(["Home", "Work", "Garden"]);

  // Another computer: nothing of this browser's storage, only the same sign-in.
  const elsewhere = await browser.newContext({ timezoneId: "Europe/Kyiv" });
  await elsewhere.addCookies(await context.cookies());
  const other = await elsewhere.newPage();
  await open(other);
  await expect.poll(() => shown(other)).toEqual(["Home", "Work", "Garden"]);
  await elsewhere.close();
});

test("a drop that leaves a folder where it is sends nothing", async ({ page }) => {
  await threeFolders(page);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
  });

  // Onto itself, and onto the bottom of the one just above it.
  await grip(page, "Home").dragTo(heading(page, "Home"), { targetPosition: { x: 60, y: 2 } });
  const box = (await section(page, "Work").boundingBox())!;
  await grip(page, "Home").dragTo(section(page, "Work"), { targetPosition: { x: 60, y: box.height - 3 } });
  await expect.poll(() => shown(page)).toEqual(["Work", "Home", "Garden"]);
  expect(writes).toEqual([]);
});

test("Undo puts the folder back where it was", async ({ page, user }) => {
  await threeFolders(page);
  await grip(page, "Work").dragTo(heading(page, "Garden"), { targetPosition: { x: 60, y: 2 } });
  await expect.poll(() => shown(page)).toEqual(["Home", "Work", "Garden"]);

  await status(page).getByRole("button", { name: "Undo" }).click();
  await expect(status(page)).toContainText("Folder “Work” is back in its place.");
  await expect(status(page).getByRole("button", { name: "Undo" })).toHaveCount(0);
  await expect.poll(() => shown(page)).toEqual(["Work", "Home", "Garden"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["Work", "Home", "Garden"]);
});

test("from the keyboard, the arrows move a folder a place at a time and the focus goes with it", async ({ page, user }) => {
  await threeFolders(page);
  await grip(page, "Garden").focus();

  // A press while the last move is being written is ignored, so each waits for it.
  const written = () => expect(grip(page, "Garden")).not.toHaveAttribute("aria-disabled");

  await page.keyboard.press("ArrowUp");
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden", "Home"]);
  await expect(status(page)).toContainText("Folder “Garden” moved.");
  await expect(grip(page, "Garden")).toBeFocused();
  await written();

  await page.keyboard.press("ArrowUp");
  await expect.poll(() => shown(page)).toEqual(["Garden", "Work", "Home"]);
  await expect(grip(page, "Garden")).toBeFocused();
  await written();
  // Already first: nothing further.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden", "Home"]);
  await expect.poll(() => user.read().folders?.map((folder) => folder.name)).toEqual(["Work", "Garden", "Home"]);
});

test("a folder placed before one deleted meanwhile goes back where it was", async ({ page, user }) => {
  await threeFolders(page);
  // Another tab deleted Work; this page still shows it.
  user.change((data) => {
    data.folders = data.folders!.filter((folder) => folder.name !== "Work");
  });

  await grip(page, "Garden").dragTo(heading(page, "Work"), { targetPosition: { x: 60, y: 2 } });
  await expect(status(page)).toContainText("does not exist");
  await expect.poll(() => shown(page)).toEqual(["Home", "Garden"]);
});

test("a folder dropped below another goes right after it, whatever followed it meanwhile", async ({ page, user }) => {
  await threeFolders(page);
  // Another tab deleted Home, which this page still shows after Work.
  user.change((data) => {
    data.folders = data.folders!.filter((folder) => folder.name !== "Home");
  });

  const box = (await section(page, "Work").boundingBox())!;
  await grip(page, "Garden").dragTo(section(page, "Work"), { targetPosition: { x: 60, y: box.height - 3 } });
  await expect(status(page)).toContainText("Folder “Garden” moved.");
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["Work", "Garden"]);
});

test("folders are not put in order while searching, which shows only some of them", async ({ page }) => {
  await threeFolders(page);
  await page.getByRole("searchbox", { name: "Search tasks and folders" }).fill("Garden");
  await expect(grip(page, "Garden")).not.toHaveAttribute("draggable", "true");
  await expect(grip(page, "Garden")).not.toHaveAttribute("tabindex");
  await page.getByRole("searchbox", { name: "Search tasks and folders" }).fill("");
  await expect(grip(page, "Garden")).toHaveAttribute("draggable", "true");
});
