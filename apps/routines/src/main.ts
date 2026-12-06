import { DEFAULT_RECORDINGS_DIR, createDb, loadConfig, systemClock } from "@deskvoice/core";
import { loadRoutines } from "./load";
import { createLogger } from "./log";
import { startRunner } from "./runner";

const log = createLogger(systemClock);
const config = loadConfig(process.env);
const db = createDb(config.databaseUrl, config.systemDatabaseUrl);
const routines = await loadRoutines();

const runner = await startRunner({
  db,
  clock: systemClock,
  secretKey: config.secretKey,
  recordingsDir: process.env.RECORDINGS_DIR ?? DEFAULT_RECORDINGS_DIR,
  routines,
  log,
  onFatal: (error) => {
    // Once the listener stops, the runner will no longer wake up. Exiting lets the orchestrator
    // start a healthy process.
    log("error", "queue listener lost; exiting", { error: error.message });
    process.exit(1);
  },
});
log("info", "routines runner started", { routines: [...routines.keys()] });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log("info", "shutting down", { signal });
  await runner.close();
  await db.close();
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
