// A page left open asks nothing of the server and writes nothing to the disk:
// nothing polls, and the browser's storage is written only when the user
// changes one of the few things it keeps.

import { addTask, expect, heading, newFolder, open, test } from "./fixtures";

test("left open, the page asks for nothing and writes nothing", async ({ page, context }) => {
  await context.addInitScript(() => {
    const writes: string[] = [];
    (window as unknown as { storageWrites: string[] }).storageWrites = writes;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      writes.push(key);
      return setItem.call(this, key, value);
    };
  });
  await page.clock.install();
  await page.clock.resume();
  await open(page);
  await newFolder(page, "Work");
  // A change reads the schedule again: that read is the change's, not the page's own.
  const reread = page.waitForResponse((response) => response.url().endsWith("/api/schedule"));
  await addTask(page, "Report", 30, "Work");
  await reread;

  const requests: string[] = [];
  page.on("request", (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  const storageWrites = () => page.evaluate(() => (window as unknown as { storageWrites: string[] }).storageWrites.splice(0));
  await storageWrites();

  await page.clock.fastForward("30:00");
  expect(requests).toEqual([]);
  expect(await storageWrites()).toEqual([]);

  // Folding is one of the things kept, and the only thing written for it.
  await heading(page, "Work").locator(".group-toggle").click();
  await expect(heading(page, "Work").locator(".group-toggle")).toHaveAttribute("aria-expanded", "false");
  expect(await storageWrites()).toEqual([expect.stringMatching(/^olive\.folded/)]);
  expect(requests).toEqual([]);
});

test("coming back to the tab reads the schedule and the settings again, once each", async ({ page }) => {
  await open(page);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  const read = page.waitForResponse((response) => response.url().endsWith("/api/schedule"));
  await page.evaluate(() => {
    for (const state of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });
  await read;
  await page.waitForTimeout(300);
  expect(requests.sort()).toEqual(["GET /api/schedule", "GET /api/settings"]);
});
