import { defineConfig } from "vitest/config";

const sources = ["packages/*/src/**/*.test.ts", "packages/*/test/**/*.test.ts", "apps/voice/src/**/*.test.ts", "apps/routines/src/**/*.test.ts", "apps/panel/src/**/*.test.ts", "scripts/**/*.test.ts"];

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: sources, exclude: ["**/*.db.test.ts", "**/node_modules/**"] } },
      // Run PostgreSQL tests serially because they share a disposable database.
      { test: { name: "db", include: sources.map((s) => s.replace(".test.ts", ".db.test.ts")), fileParallelism: false, globalSetup: ["scripts/test-db-setup.ts"] } },
      // Repository checks use local files and require no database, network, or system clock.
      { test: { name: "fences", include: ["fences/**/*.test.ts"] } },
    ],
  },
});
