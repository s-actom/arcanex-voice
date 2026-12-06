import type { Clock } from "./types";

/** Reads the system clock. All other product code receives a `Clock` or `Date`. */
export const systemClock: Clock = { now: () => new Date() };
