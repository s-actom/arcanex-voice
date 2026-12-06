import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Call recordings directory: the voice process writes, the panel reads, and routines delete files
 * under retention rules.
 */
export const DEFAULT_RECORDINGS_DIR = "/recordings";

/**
 * Per-organization recording setting (`calls.recording_enabled` in `settings`, decision 0016).
 * Defaults to disabled so upgrades do not start recording without an operator decision. Only `true`
 * enables it.
 */
export const CALL_RECORDING_SETTING = "calls.recording_enabled";
export const callRecordingOf = (stored: unknown): boolean => stored === true;

/** Recording path: one directory per organization and one WAV per call. */
export function recordingPath(dir: string, organizationId: string, callId: string): string {
  return path.join(dir, organizationId, `${callId}.wav`);
}

/**
 * Recording retention deletes files for one organization written before `before` and returns the
 * count. Uses the file timestamp from when the call ended. A missing directory means no calls have
 * been recorded yet, so there is nothing to delete.
 */
export async function purgeRecordings(dir: string, organizationId: string, before: Date): Promise<number> {
  if (!/^[0-9a-f-]{36}$/i.test(organizationId)) throw new Error("purgeRecordings needs one organization id");
  const folder = path.join(dir, organizationId);
  const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(".wav")) continue;
    const file = path.join(folder, name);
    const info = await stat(file).catch(() => null);
    if (!info || info.mtime >= before) continue;
    await rm(file, { force: true });
    removed += 1;
  }
  return removed;
}
