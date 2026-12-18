import { defineConfig, devices } from "@playwright/test";

// The page tests drive the built page (`npm run build` first) against the bot's
// own web app, which `e2e/server.py` runs over a temporary data directory.
const port = Number(process.env.E2E_PORT ?? 8765);
const python = process.env.PYTHON ?? "python3";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 1000 },
    // The page reads every time as the bot's wall clock, which is Kyiv's.
    timezoneId: "Europe/Kyiv",
    locale: "en-GB",
    // Kept for a failed test only (test-results/), to open with `npx playwright show-trace`.
    trace: "retain-on-failure",
  },
  webServer: {
    command: `${python} e2e/server.py ../src/static/schedule ${port}`,
    url: `http://127.0.0.1:${port}/__test__/ready`,
    reuseExistingServer: false,
    stdout: "pipe",
    timeout: 30_000,
    // Without it Playwright kills the server outright, and the temporary data
    // directory it serves from is left behind on every run.
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
  },
});
