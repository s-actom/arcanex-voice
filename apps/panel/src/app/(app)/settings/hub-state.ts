import type { ServiceData } from "./optional-service";

/**
 * Settings hub card status (hub design, part 3). Each value comes from a `GET` route already called by the
 * relevant settings page. Use `null` when unavailable or uncertain so the card shows no status. A false
 * "pronto" is worse than none.
 */
export type HubState = "ready" | "missing" | "off";

/** Voice Engines uses the same key check as the setup step (`engineReady`). */
export const enginesState = (ready: boolean | undefined): HubState | null => (ready === undefined ? null : ready ? "ready" : "missing");

/**
 * WhatsApp via QR Code (`GET /whatsapp`, for users with configuration access). Show "Pronto" only when the
 * service is up (the condition for `up` on the WhatsApp page) and the session is connected. With the service
 * down, the route returns the last saved status without asking WAHA. An absent service is "desligado". Other
 * combinations are incomplete.
 */
export function whatsappState(data: Pick<ServiceData, "available" | "service" | "status"> | undefined): HubState | null {
  if (data === undefined) return null;
  if (data.service === "absent") return "off";
  return data.available === true && data.service === "running" && data.status === "connected" ? "ready" : "missing";
}

/** Webhooks (`GET /settings/webhooks.allowed`). No address means "desligado". Any address leaves the state blank. */
export const webhooksState = (value: readonly unknown[] | null | undefined, loaded: boolean): HubState | null => (loaded && (value ?? []).length === 0 ? "off" : null);
