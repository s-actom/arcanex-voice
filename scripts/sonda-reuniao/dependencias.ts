/**
 * Use the panel’s Playwright dependency (`apps/panel`, `@playwright/test`), which already supports
 * browser tests. This keeps the root `package.json` and lockfile unchanged, as in
 * `scripts/bancada-de-voz/dependencias.ts`.
 */
import { createRequire } from "node:module";
// Import types from pnpm’s root path. TypeScript cannot find the `playwright/test` re-export in
// `@playwright/test` through the panel’s symlink.
import type * as Playwright from "../../node_modules/.pnpm/node_modules/@playwright/test";

const doPainel = createRequire(new URL("../../apps/panel/package.json", import.meta.url));

/** Load Playwright only when the probe runs. Unit tests do not open a browser. */
export const loadPlaywright = (): typeof Playwright => doPainel("@playwright/test") as typeof Playwright;
export type Page = Playwright.Page;
