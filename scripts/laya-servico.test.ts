// Run deploy/laya/test_server.py via `pnpm test`. The `images` job does not build deploy/laya/, so
// this is how CI exercises the Python server. A stub replaces the model, avoiding torch, Docker,
// and external network access.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const LAYA_DIR = fileURLToPath(new URL("../deploy/laya", import.meta.url));

describe("Laya service (deploy/laya/server.py)", () => {
  it("passes its Python tests with a simulated model", () => {
    const run = spawnSync("python3", ["-I", "-B", "-m", "unittest", "discover", "-s", LAYA_DIR, "-p", "test_*.py"], { encoding: "utf8", timeout: 60_000 });
    // Fail with a clear message if python3 is missing instead of silently skipping.
    expect(run.error?.message ?? null).toBeNull();
    expect({ status: run.status, saida: run.status === 0 ? "" : run.stderr }).toEqual({ status: 0, saida: "" });
    expect(run.stderr).toMatch(/Ran \d+ tests/);
  }, 60_000);
});
