// dono: Gonçalo Ferro
// motivo: Rule 13 in AGENTS.md requires E.164 for phone comparisons, including the do-not-call
//   list. Normalize with `toE164` before storing a number. The `_e164` suffix identifies normalized
//   columns in the schema.
//   Limit: names such as `phone_raw` and `rename column` require review.
// revisar em: 2027-05-12
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

const MIGRATIONS = "db/migrations";
// A column can appear within `create table` on an indented line, or in `alter table ... add column`.
const COLUMN = /^(?:\s{2,}|.*\badd\s+column\s+(?:if\s+not\s+exists\s+)?)([a-z][a-z0-9_]*)\s+(text|varchar)\b/i;
// Match a telephone name at the end of the field. `whatsapp_service` stores service state rather
// than a number.
const PHONE = /(^|_)(phone|whatsapp|celular|telefone|mobile|caller_id|number)(_e164)?$/;
const E164 = /_e164$/;
const isSql = (file: string): boolean => file.endsWith(".sql");

/** Ignore comments such as `-- phone text` because they define no columns. */
const code = (source: string): string => source.replace(/--[^\n]*/g, "");

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, MIGRATIONS, isSql)) {
    for (const line of code(read(root, file)).split("\n")) {
      const column = COLUMN.exec(line)?.[1];
      if (!column) continue;
      if (PHONE.test(column) && !E164.test(column)) {
        violations.push(`${file}: column \`${column}\` stores a phone number without an \`_e164\` suffix`);
      }
    }
  }
  return violations;
}

describe("phones-are-e164", () => {
  it("requires phone column names ending in _e164", () => {
    expectClean(
      check(REPO_ROOT),
      "Normalize with `toE164` from packages/core before saving and use a `*_e164` column name so do-not-call comparisons match.",
    );
  });

  it("rejects phone columns without _e164 and accepts normalized columns", () => {
    expect(check(fixture("phones-are-e164"))).toEqual([
      "db/migrations/20260101T000000_lead_phone.sql: column `phone` stores a phone number without an `_e164` suffix",
      "db/migrations/20260101T000000_lead_phone.sql: column `caller_phone` stores a phone number without an `_e164` suffix",
    ]);
  });
});
