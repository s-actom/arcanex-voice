import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// OWASP's recommended scrypt cost (64 MiB). Each hash records its cost so the default can increase
// without invalidating older passwords.
const COST = { N: 2 ** 16, r: 8, p: 2 };
const KEY_BYTES = 64;
const SALT_BYTES = 16;

function derive(password: string, salt: Buffer, cost: { N: number; r: number; p: number }, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // The Node default (32 MiB) is below the memory required for this cost.
    scrypt(password, salt, length, { ...cost, maxmem: 256 * cost.N * cost.r }, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

/** Formato: `scrypt:<N>:<r>:<p>:<sal>:<hash>`, sal e hash em base64. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, COST, KEY_BYTES);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64"), key.toString("base64")].join(":");
}

/** Returns `false` for stored values in an unknown format so an invalid hash cannot authenticate. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, saltPart, hashPart] = stored.split(":");
  if (scheme !== "scrypt" || saltPart === undefined || hashPart === undefined) return false;
  const cost = { N: Number(n), r: Number(r), p: Number(p) };
  if (![cost.N, cost.r, cost.p].every((value) => Number.isSafeInteger(value) && value > 0)) return false;
  const expected = Buffer.from(hashPart, "base64");
  if (expected.length === 0) return false;
  const actual = await derive(password, Buffer.from(saltPart, "base64"), cost, expected.length);
  return timingSafeEqual(actual, expected);
}

/** Store only the hash of the session token in the database. The browser holds the cleartext token. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
