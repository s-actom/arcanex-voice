import { toE164 } from "@deskvoice/core/phone";

/**
 * Number "Esquecer este número" will forget, normalized exactly as the server sees it using the route's
 * `toE164`. Name the normalized number in the confirmation. `null` means invalid number, which the panel
 * rejects before opening confirmation. Import from `@deskvoice/core/phone` because the package root includes
 * `pg`, which cannot run in the browser.
 */
export function forgetTarget(typed: string): string | null {
  return toE164(typed);
}
