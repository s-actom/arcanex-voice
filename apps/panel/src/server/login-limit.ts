import { cleanText, hashPassword } from "@deskvoice/core";
import { UNKNOWN_IP, addressBucket, clientIp } from "./client-ip";
import { ApiError, type ServerDeps } from "./context";
import { loginLimiter } from "./rate-limit";

/**
 * Password verification limit by email, shared between sign-in and invitation acceptance by an existing
 * account. A shared limit prevents invitations from opening a second allowance.
 */

type RateLimit = { max: number; windowMs: number };
// Email and address pair: 5 failures in 15 minutes, matching the old per-email limit.
const PAIR_LIMIT: RateLimit = { max: 5, windowMs: 15 * 60 * 1000 };
// Address across all emails: 20 in 15 minutes to limit attempts on many accounts from one place. This cap is
// above the pair limit so one person's failed sign-in does not block the entire office or tunnel. Each
// account still gets 5 per address.
const ADDRESS_LIMIT: RateLimit = { max: 20, windowMs: 15 * 60 * 1000 };
// Email across all addresses: 50 per hour for distributed attempts. Each address can make at most 20
// attempts per email per hour. Reaching 50 requires at least 3 addresses over the hour (10 concurrently, or
// /64 blocks in IPv6). The owner must wait while the cap is full.
const ACCOUNT_LIMIT: RateLimit = { max: 50, windowMs: 60 * 60 * 1000 };

export interface PasswordAttempt {
  /** When the password matches, reset the email and pair counters and refund this attempt to the address counter. */
  succeeded(): void;
  /** When the request ends before checking the password, release the attempt. */
  release(): void;
}

/**
 * Reserve an attempt for the email before any `await`. Of concurrent requests, only those that fit the limit
 * proceed. Return 429 when any key is full. An unreleased reservation counts as a failure.
 */
export function reservePasswordAttempt(email: string, request: Request, deps: ServerDeps): PasswordAttempt {
  const now = deps.clock.now();
  // Normalize the key using `queryOf` (`packages/core/src/storable.ts`) so email variants that refer to the
  // same database account cannot get distinct keys.
  const address = cleanText(email).trim().toLowerCase();
  // Normalize the address as the limiter does, using the IPv6 /64 prefix so someone with a whole block
  // cannot use a new "endereço" every time.
  const ip = addressBucket(clientIp(request.headers.get("x-forwarded-for"), deps.trustedProxyHops));
  // Count lockouts by email and address. A person guessing someone's password locks only their own address
  // for that email, leaving the owner able to sign in from elsewhere. Without a trusted IP, the pair becomes
  // "e-mail + unknown", which restores the old per-email limit. No "ip:unknown" key is shared across
  // everyone because five errors from a stranger could lock the whole installation.
  const limits: Array<[string, RateLimit]> = [
    [`pair:${address}|${ip}`, PAIR_LIMIT],
    [`email:${address}`, ACCOUNT_LIMIT],
  ];
  if (ip !== UNKNOWN_IP) limits.push([`ip:${ip}`, ADDRESS_LIMIT]);
  const taken: string[] = [];
  for (const [key, limit] of limits) {
    if (!loginLimiter.take(key, now, limit)) {
      for (const reserved of taken) loginLimiter.release(reserved, now);
      throw new ApiError(429, "too_many_attempts", "Too many sign-in attempts. Wait a few minutes and try again.");
    }
    taken.push(key);
  }
  return {
    succeeded() {
      loginLimiter.clear(`pair:${address}|${ip}`);
      loginLimiter.clear(`email:${address}`);
      if (ip !== UNKNOWN_IP) loginLimiter.release(`ip:${ip}`, now);
    },
    release() {
      for (const key of taken) loginLimiter.release(key, now);
    },
  };
}

// When no account exists, check the password against this hash. The same hashing cost as a registered email
// keeps timing from identifying accounts. Sign-in and invitation acceptance both use it.
let decoy: Promise<string> | undefined;

/** Dummy hash, computed once per process. */
export function decoyHash(): Promise<string> {
  decoy ??= hashPassword("decoy");
  return decoy;
}
