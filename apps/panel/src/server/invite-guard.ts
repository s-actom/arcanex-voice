import { UNKNOWN_IP, clientIp } from "./client-ip";
import { ApiError, type ServerDeps } from "./context";
import { loginLimiter } from "./rate-limit";

export const INVALID_INVITE = (): ApiError => new ApiError(404, "invite_invalid", "This invite is not valid. Ask whoever invited you for a new one.");

/**
 * Limit public invitation routes by IP using the sign-in limiter so tokens cannot be checked without limit.
 * Return a function to release the reservation for a valid invitation so only errors count.
 */
export function guardInviteAttempt(request: Request, deps: ServerDeps): () => void {
  const ip = clientIp(request.headers.get("x-forwarded-for"), deps.trustedProxyHops);
  // Without a trusted address, omit the IP key for the same reason as sign-in.
  if (ip === UNKNOWN_IP) return () => undefined;
  const key = `invite:${ip}`;
  const now = deps.clock.now();
  if (!loginLimiter.take(key, now)) throw new ApiError(429, "too_many_attempts", "Too many attempts. Wait a few minutes and try again.");
  return () => loginLimiter.release(key, now);
}
