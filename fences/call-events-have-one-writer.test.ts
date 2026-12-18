// dono: Gonçalo Ferro
// motivo: Rule 8 in AGENTS.md requires call events to use a known type in `call_events`. Only
//   `recordEvent` validates that type. A direct insert can create events the timeline cannot display.
//   Limit: detects unqualified `insert into call_events` under `apps/` and `packages/`. Review
//   `update`, `delete`, `public.call_events`, and SQL under `db/queries/` or `install/` separately.
// revisar em: 2027-05-12
import { describe, it, expect } from "vitest";
import { REPO_ROOT, exists, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

const WRITER = "packages/core/src/events.ts";
const INSERTS = /insert\s+into\s+call_events/i;
const VALIDATES = /CALL_EVENT_KINDS\.includes/;

/**
 * Ignore comments so mentioning the writer does not count as implementing it. The `[^:"']` guard
 * preserves `https://`.
 */
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

function check(root: string): string[] {
  const violations: string[] = [];
  const files = [...listFiles(root, "apps", isSource), ...listFiles(root, "packages", isSource)].filter((file) => !isTest(file));
  for (const file of files) {
    if (file === WRITER) continue;
    if (INSERTS.test(code(read(root, file)))) violations.push(`${file}: writes to \`call_events\` outside \`recordEvent\``);
  }
  // `recordEvent` validates the event vocabulary. Without that check the type accepts arbitrary
  // text. The fixture contains only the violating file, so check for the writer only when it is
  // present.
  if (exists(root, WRITER)) {
    const writer = code(read(root, WRITER));
    if (INSERTS.test(writer) && !VALIDATES.test(writer)) {
      violations.push(`${WRITER}: writes to \`call_events\` without checking \`CALL_EVENT_KINDS\``);
    }
  }
  return violations;
}

describe("call-events-have-one-writer", () => {
  it("uses recordEvent as the single writer for call_events and validates event types", () => {
    expectClean(
      check(REPO_ROOT),
      "Use `recordEvent(q, callId, kind, payload, at)` from @deskvoice/core. It validates the kind against `CALL_EVENT_KINDS` and takes the organization from the call.",
    );
  });

  it("rejects direct insertion into call_events and accepts the designated writer", () => {
    expect(check(fixture("call-events-have-one-writer"))).toEqual([
      "apps/voice/src/grava.ts: writes to `call_events` outside `recordEvent`",
    ]);
  });
});
