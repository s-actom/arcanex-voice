// `queryOf` in `with-org.ts` runs `storableParam` on every query parameter. Remove `U+0000` before it
// reaches a PostgreSQL `text` column so the write succeeds.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOrganization, openTestDbs } from "../test/helpers";
import { enqueueTask, failTask } from "./queue";
import { withOrg, withSystem } from "./with-org";

const { app, owner } = openTestDbs();
let org: string;

// All files share one queue, and `claimTask` would pick older tasks left by another test first. Move this
// task to `running` by ID instead. Its clock is in 2005, and the test clears its prior-run rows first.
const t0 = new Date("2005-01-01T00:00:00Z");

beforeAll(async () => {
  org = await createOrganization(app, "storable param");
});
beforeEach(async () => {
  await owner.pool.query("delete from tasks where run_at >= '2005-01-01Z' and run_at < '2006-01-01Z'");
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

const agentWith = (name: string, vocabulary: string[]) =>
  withOrg(app, org, async (q) => (await q.one<{ id: string }>("insert into agents (organization_id, name, engine, vocabulary) values ($1, $2, 'simulated', $3) returning id", [org, name, vocabulary]))?.id as string);
const agentRow = (id: string) =>
  withOrg(app, org, (q) => q.one<{ name: string; vocabulary: string[]; n: number }>("select name, vocabulary, array_length(vocabulary, 1) as n from agents where id = $1", [id]));

describe("a parameter the database cannot store", () => {
  it("a task whose error contains U+0000 returns to queued with the null character removed from last_error", async () => {
    const id = await withOrg(app, org, (q) => enqueueTask(q, { kind: "storable", payload: {}, runAt: t0 }));
    await owner.pool.query("update tasks set status = 'running', attempts = attempts + 1 where id = $1 and status = 'queued'", [id]);
    expect(await failTask(app, id, "HTTP 502: corpo\u0000 do provedor", t0)).toMatchObject({ status: "queued" });
    const row = (await owner.pool.query("select status, attempts, last_error from tasks where id = $1", [id])).rows[0];
    expect(row).toEqual({ status: "queued", attempts: 1, last_error: "HTTP 502: corpo do provedor" });
  });

  it("keeps text[] values in order when removing U+0000 from an item", async () => {
    const id = await agentWith("Vocabulário", ["Ana\u0000 Lima", "ARCANEX Voice", "\u0000"]);
    expect(await agentRow(id)).toEqual({ name: "Vocabulário", vocabulary: ["Ana Lima", "ARCANEX Voice", ""], n: 3 });
  });

  it("o texto literal \\u0000 (seis caracteres), o acento e o emoji passam intactos, na coluna text e no text[]", async () => {
    const literal = "antes \\u0000 depois, ação 🎉";
    // A backslash, u, and four zeros are six text characters, with no actual null character.
    expect([...literal.slice(6, 12)]).toEqual(["\\", "u", "0", "0", "0", "0"]);
    const id = await agentWith(literal, [literal]);
    expect(await agentRow(id)).toEqual({ name: literal, vocabulary: [literal], n: 1 });
  });

  it("replaces a lone surrogate with U+FFFD and preserves an emoji surrogate pair", async () => {
    const id = await agentWith("meio \uD83C e par 🎉", []);
    expect((await agentRow(id))?.name).toBe("meio � e par 🎉");
  });

  it("sanitizes an object for jsonb and preserves dates, numbers, booleans, and null", async () => {
    const at = new Date("2005-06-07T08:09:10.123Z");
    const row = await withSystem(app, (q) =>
      q.one<{ payload: unknown; at: Date; n: number; b: boolean; nothing: null }>("select $1::jsonb as payload, $2::timestamptz as at, $3::int as n, $4::boolean as b, $5::text as nothing", [
        { motivo: "fim\u0000.", "chave\u0000": [1, "x\u0000"], at },
        at,
        42,
        true,
        null,
      ]),
    );
    expect(row).toEqual({ payload: { motivo: "fim.", chave: [1, "x"], at: at.toISOString() }, at, n: 42, b: true, nothing: null });
  });

  it("sanitizes serialized jsonb (storableJsonText) by removing null characters and replacing lone surrogates with U+FFFD while preserving literal \\u0000", async () => {
    const payload = { nota: "corpo\u0000 do provedor\uD83D", literal: "\\u0000", "chave\u0000": 1 };
    const id = await withOrg(app, org, (q) => enqueueTask(q, { kind: "storable", payload, runAt: t0 }));
    const row = (await owner.pool.query("select payload from tasks where id = $1", [id])).rows[0];
    expect(row).toEqual({ payload: { nota: "corpo do provedor\uFFFD", literal: "\\u0000", chave: 1 } });
  });

  it("the where value still matches the right row, and sanitizing changes only text that contained a null character", async () => {
    const id = await agentWith("Recepção da tarde", []);
    const other = await agentWith("Recepção da manhã", []);
    const found = await withOrg(app, org, (q) => q.many<{ id: string }>("select id from agents where name = $1 and id = any($2::uuid[])", ["Recepção da tarde", [id, other]]));
    expect(found.map((row) => row.id)).toEqual([id]);
  });
});
