// dono: Gonçalo Ferro
// motivo: Rule 12 in AGENTS.md requires encryption at rest for secrets. The `_enc` suffix
//   identifies encrypted data and `_hash` marks values stored only for comparison. These names
//   help reviewers catch plaintext columns such as `trunk_password text` before backups include
//   the secret in cleartext.
//   Limit: the check sees column names at creation. Review column renames and stored values.
// revisar em: 2027-05-12
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

const MIGRATIONS = "db/migrations";
// A column can appear within `create table` on an indented line, or in `alter table ... add column`.
const COLUMN = /^(?:\s{2,}|.*\badd\s+column\s+(?:if\s+not\s+exists\s+)?)([a-z][a-z0-9_]*)\s+(text|bytea|varchar|jsonb|uuid)\b/i;
const SECRET = /(^|_)(secret|token|password|senha|api_key|credential|private_key)(_|$)/;
const PROTECTED = /_(enc|hash)$/;
const isSql = (file: string): boolean => file.endsWith(".sql");

/** Ignore comments such as `-- phone text` because they define no columns. */
const code = (source: string): string => source.replace(/--[^\n]*/g, "");

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, MIGRATIONS, isSql)) {
    for (const line of code(read(root, file)).split("\n")) {
      const column = COLUMN.exec(line)?.[1];
      if (!column) continue;
      if (SECRET.test(column) && !PROTECTED.test(column)) {
        violations.push(`${file}: column \`${column}\` stores a secret without an \`_enc\` or \`_hash\` suffix`);
      }
    }
  }
  return violations;
}

describe("secret-columns-are-encrypted", () => {
  it("requires secret columns ending in _enc or _hash", () => {
    expectClean(
      check(REPO_ROOT),
      "Use `encryptSecret` and `decryptSecret` from packages/core/src/secrets.ts for columns ending in `_enc`. Use a hash and the `_hash` suffix for passwords and tokens. The suffix identifies protected data in dumps.",
    );
  });

  it("rejects plaintext secret columns and accepts _enc or _hash", () => {
    expect(check(fixture("secret-columns-are-encrypted"))).toEqual([
      "db/migrations/20260101T000000_trunk_password.sql: column `trunk_password` stores a secret without an `_enc` or `_hash` suffix",
      "db/migrations/20260101T000000_trunk_password.sql: column `api_token` stores a secret without an `_enc` or `_hash` suffix",
    ]);
  });
});
