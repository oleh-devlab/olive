// The folders are put in the user's order by dragging their headings with the
// mouse, or with the arrows among a heading's buttons -- from a touch screen,
// a keyboard or a screen reader. The order is kept on the
// server with the user's folders, so every page they open, on any computer,
// lists them so; a move is undone from its notice, and a refused one goes back.

import type { Page } from "@playwright/test";

import { addTask, expect, heading, hold, newFolder, open, status, TASKS, test } from "./fixtures";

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
const arrow = (page: Page, name: string, way: "up" | "down") =>
  heading(page, name).getByRole("button", { name: `Move “${name}” ${way}` });
// A move being written leaves its heading marked so; the next waits for it.
const written = (page: Page, name: string) => expect(heading(page, name)).not.toHaveClass(/saving/);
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
  await expect(status(page)).toContainText("Folder “Garden” moved above “Work”.");
  await expect.poll(() => shown(page)).toEqual(["Garden", "Work", "Home"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["Garden", "Work", "Home"]);

  // Below Work, which is taller with its task in it.
  const box = (await section(page, "Work").boundingBox())!;
  await grip(page, "Garden").dragTo(section(page, "Work"), { targetPosition: { x: 60, y: box.height - 3 } });
  await expect(status(page)).toContainText("Folder “Garden” moved below “Work”.");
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

test("from the keyboard, a heading's arrows move its folder a place at a time and keep the focus", async ({ page, user }) => {
  await threeFolders(page);
  await arrow(page, "Garden", "up").focus();
  // Shown while it has the focus, though only pointing at a heading shows them otherwise.
  await expect(arrow(page, "Garden", "up")).toHaveCSS("opacity", "1");
  await expect(arrow(page, "Work", "up")).toHaveCSS("opacity", "0");

  await page.keyboard.press("Enter");
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden", "Home"]);
  await expect(status(page)).toContainText("Folder “Garden” moved above “Home”.");
  await expect(arrow(page, "Garden", "up")).toBeFocused();
  await written(page, "Garden");

  await page.keyboard.press("Space");
  await expect.poll(() => shown(page)).toEqual(["Garden", "Work", "Home"]);
  await expect(arrow(page, "Garden", "up")).toBeFocused();
  await written(page, "Garden");
  // Already first: it says so, keeps the focus, and does nothing.
  await expect(arrow(page, "Garden", "up")).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(arrow(page, "Garden", "down")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(status(page)).toContainText("Folder “Garden” moved below “Work”.");
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden", "Home"]);
  await expect(arrow(page, "Garden", "down")).toBeFocused();
  await expect.poll(() => user.read().folders?.map((folder) => folder.name)).toEqual(["Work", "Garden", "Home"]);
});

test("on a touch screen, which cannot drag, the arrows are always there", async ({ page: signedIn, browser, context }) => {
  await open(signedIn);
  const phone = await browser.newContext({
    timezoneId: "Europe/Kyiv",
    viewport: { width: 400, height: 800 },
    hasTouch: true,
    isMobile: true,
  });
  await phone.addCookies(await context.cookies());
  const page = await phone.newPage();
  await threeFolders(page);
  await expect(arrow(page, "Home", "down")).toHaveCSS("opacity", "1");
  await arrow(page, "Home", "down").tap();
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden", "Home"]);
  await phone.close();
});

test("Undo puts a folder back after what was before it when what followed it is gone", async ({ page, user }) => {
  await open(page);
  for (const name of ["A", "B", "C", "D"]) await newFolder(page, name);
  await arrow(page, "B", "down").click();
  await expect.poll(() => shown(page)).toEqual(["A", "C", "B", "D"]);
  await written(page, "B");
  // Its Undo would put it back before C, which another tab has deleted
  // meanwhile, moving B to the end too.
  user.change((data) => {
    const [a, , b, d] = data.folders!;
    data.folders = [a, d, b];
  });

  await status(page).getByRole("button", { name: "Undo" }).click();
  await expect(status(page)).toContainText("Folder “B” is back in its place.");
  await expect.poll(() => shown(page)).toEqual(["A", "B", "D"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["A", "B", "D"]);
});

test("an Undo pressed while another move is saved is done once that one is", async ({ page, user }) => {
  await threeFolders(page);
  await arrow(page, "Work", "down").click();
  await expect.poll(() => shown(page)).toEqual(["Home", "Work", "Garden"]);
  await written(page, "Work");

  const release = await hold(page, "**/api/folders/*/place");
  await arrow(page, "Garden", "up").click();
  await expect.poll(() => shown(page)).toEqual(["Home", "Garden", "Work"]);
  await status(page).getByRole("button", { name: "Undo" }).click();
  // Released, the gate lets every request after through as well.
  release();

  // Work back before Home, where it was, with Garden's move kept -- and the
  // Undo Garden's move offered meanwhile still offered beside it.
  await expect(status(page)).toContainText("Folder “Work” is back in its place.");
  await expect(status(page)).toContainText("Folder “Garden” moved above “Work”.");
  await expect.poll(() => shown(page)).toEqual(["Work", "Home", "Garden"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["Work", "Home", "Garden"]);
  await status(page).getByRole("button", { name: "Undo" }).click();
  await expect(status(page)).toContainText("Folder “Garden” is back in its place.");
});

test("Undo of a folder deleted or renamed since says so, by the name it has now", async ({ page, user }) => {
  await threeFolders(page);
  await arrow(page, "Home", "down").click();
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden", "Home"]);
  await written(page, "Home");
  // Another tab renamed it, and deleted both it was between.
  user.change((data) => {
    data.folders = data.folders!.filter((folder) => folder.name === "Home").map((folder) => ({ ...folder, name: "House" }));
  });
  await status(page).getByRole("button", { name: "Undo" }).click();
  await expect(status(page)).toContainText("Folder “House” stays where it is: what it was between is gone.");

  await newFolder(page, "Study");
  await arrow(page, "House", "down").click();
  await written(page, "House");
  user.change((data) => {
    data.folders = data.folders!.filter((folder) => folder.name !== "House");
  });
  await status(page).getByRole("button", { name: "Undo" }).click();
  await expect(status(page)).toContainText("Folder “House” is gone.");
  await expect.poll(() => shown(page)).toEqual(["Study"]);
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
  await expect(status(page)).toContainText("Folder “Garden” moved below “Work”.");
  await expect.poll(() => shown(page)).toEqual(["Work", "Garden"]);
  expect(user.read().folders?.map((folder) => folder.name)).toEqual(["Work", "Garden"]);
});

test("folders are not put in order while searching, which shows only some of them", async ({ page }) => {
  await threeFolders(page);
  await page.getByRole("searchbox", { name: "Search tasks and folders" }).fill("Garden");
  await expect(grip(page, "Garden")).not.toHaveAttribute("draggable", "true");
  await expect(arrow(page, "Garden", "up")).toHaveAttribute("aria-disabled", "true");
  await expect(arrow(page, "Garden", "up")).toHaveAttribute("title", "Folders are not put in order while searching");
  await page.getByRole("searchbox", { name: "Search tasks and folders" }).fill("");
  await expect(grip(page, "Garden")).toHaveAttribute("draggable", "true");
});
