import type { Clock } from "@deskvoice/core";

export type Logger = (level: "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;

/** Prints one JSON line per event to stdout for `docker logs` and collectors. */
export function createLogger(clock: Clock, write: (line: string) => void = (line) => void process.stdout.write(line)): Logger {
  return (level, message, fields = {}) => write(`${JSON.stringify({ at: clock.now().toISOString(), level, message, ...fields })}\n`);
}

export const silentLogger: Logger = () => undefined;

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
