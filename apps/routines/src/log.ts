import type { Clock } from "@deskvoice/core";

export type Logger = (level: "info" | "error", message: string, fields?: Record<string, unknown>) => void;

/** Writes one JSON line per event to stdout, where `docker logs` and other collectors can read it. */
export function createLogger(clock: Clock, write: (line: string) => void = (line) => void process.stdout.write(line)): Logger {
  return (level, message, fields = {}) => write(`${JSON.stringify({ at: clock.now().toISOString(), level, message, ...fields })}\n`);
}
