import type { CallEvent } from "./types";

/**
 * Call details badge (design R6, slice 4) for the latest lead temperature the analyst read on time. Return
 * `null` when there is no analyst, temperature is disabled, or no read arrived on time. Late and failed
 * reads tell us nothing about the conversation.
 */
export function lastTemperature(events: readonly CallEvent[]): { score: number; at: string } | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind !== "analyst_read" || event.payload.onTime !== true) continue;
    const temperature = event.payload.temperature;
    if (typeof temperature !== "object" || temperature === null || !("score" in temperature)) continue;
    const score = Number(temperature.score);
    if (Number.isFinite(score)) return { score, at: event.at };
  }
  return null;
}
