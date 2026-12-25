import { defineConfig } from "vitest/config";

// The unit tests of what the page works out apart from React: search.ts,
// edits.ts with the tables' real columns, calendar.ts, timer.ts, dates.ts.
// They run in Node, without a browser and without the bot. The clock they read
// is set per test (vi.setSystemTime); the time zone is set here, before the
// workers start, so "today" and a date without an offset mean the same on
// every machine.
process.env.TZ = "Europe/Kyiv";

export default defineConfig({
  test: {
    include: ["unit/**/*.test.ts"],
  },
});
