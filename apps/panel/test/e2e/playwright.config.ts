import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests drive Chromium against a running panel and start no services. In CI, run them in job
 * `install` after the real installation. Locally, use the panel you started (see skill
 * `deskvoice-contribuir`).
 *
 * `DESKVOICE_E2E_URL` is the panel URL, defaulting to the installer's local port when no domain is set.
 * `DESKVOICE_E2E_EMAIL` and `DESKVOICE_E2E_PASSWORD` identify the owner and are supplied through environment
 * variables only.
 */
export default defineConfig({
  testDir: ".",
  // Rastros e capturas em `test-results/`, relatório em `playwright-report/`: nomes que as cercas
  // e o `.gitignore` já tratam como saída gerada.
  outputDir: "test-results",
  // One panel and one database. Run serially, with each test using data it creates.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // Allow one retry in CI, where the browser shares the runner with the full installation, to tell
  // persistent failures from intermittent ones. A test passing only on retry still fails the job. A browser
  // flake against a real installation usually indicates a product race such as rendering before data
  // arrives. Reports upload only on failure, so green "flaky" would hide the race.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]] : [["list"]],
  use: {
    baseURL: process.env.DESKVOICE_E2E_URL ?? "http://127.0.0.1:3080",
    // Specs use English unless they select a different dashboard language explicitly.
    locale: "en-US",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
