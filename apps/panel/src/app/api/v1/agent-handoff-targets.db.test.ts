// "Pode passar a ligação para" through the agent API (slice 4b of 13/11, section 4.2, record 0020). Writes
// check targets with readable refusal reasons within the organization (`withOrg`). Deleting an agent removes
// its ID from other agents' lists.
import { createDb, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forceHandoffTargets } from "../../../../../../packages/core/test/helpers";
import { call, createOrganization, createUser, startPanel } from "../../../../test/kit";
import { requireHandoffTargets } from "../../../server/shapes";
import { DELETE as deleteAgent, GET as getAgent, PATCH as patchAgent } from "./agents/[id]/route";
import { GET as listAgents, POST as createAgent } from "./agents/route";

const panel = startPanel();
// Only the schema owner can disable the checking trigger to create a case the schema normally forbids.
const schemaOwner = createDb(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
let org: string;
let otherOrg: string;
let owner: string;
let admin: string;
let operator: string;
let otherOwner: string;

beforeAll(async () => {
  org = await createOrganization(panel.app, "handoff-targets");
  otherOrg = await createOrganization(panel.app, "handoff-targets-other");
  owner = (await createUser(panel.app, org, "owner")).cookie;
  admin = (await createUser(panel.app, org, "admin")).cookie;
  operator = (await createUser(panel.app, org, "operator")).cookie;
  otherOwner = (await createUser(panel.app, otherOrg, "owner")).cookie;
});
afterAll(async () => {
  await schemaOwner.close();
  await panel.close();
});

const newAgent = async (cookie: string, name: string, extra: Record<string, unknown> = {}): Promise<string> => {
  const created = await call(createAgent, { method: "POST", cookie, body: { name, engine: "simulated", ...extra } });
  expect(created.status).toBe(200);
  return (created.data as { id: string }).id;
};
const targetsOf = (organizationId: string, id: string): Promise<string[] | undefined> =>
  withOrg(panel.app, organizationId, async (q) => (await q.one<{ agent_handoff_targets: string[] }>("select agent_handoff_targets from agents where id = $1", [id]))?.agent_handoff_targets);

describe("Allowed handoff targets", () => {
  it("Defaults to an empty list and lets agent editors select and clear targets", async () => {
    const recepcao = await newAgent(owner, "Recepção");
    const vendas = await newAgent(owner, "Vendas");
    const agenda = await newAgent(owner, "Agenda");
    expect((await call(getAgent, { cookie: owner, params: { id: recepcao } })).data).toMatchObject({ agentHandoffTargets: [] });

    const saved = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets: [vendas, agenda, vendas] } });
    expect([saved.status, saved.data]).toMatchObject([200, { agentHandoffTargets: [vendas, agenda] }]);
    expect(await targetsOf(org, recepcao)).toEqual([vendas, agenda]);
    // Editing an unrelated field keeps the list intact.
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { name: "Recepção!" } })).data).toMatchObject({ agentHandoffTargets: [vendas, agenda] });
    // The admin can set it too and the agent list returns the field.
    expect((await call(patchAgent, { method: "PATCH", cookie: admin, params: { id: recepcao }, body: { agentHandoffTargets: [agenda] } })).status).toBe(200);
    expect((await call(listAgents, { cookie: owner })).data).toContainEqual(expect.objectContaining({ id: recepcao, agentHandoffTargets: [agenda] }));
    // Creation accepts it as well.
    const nova = await newAgent(owner, "Triagem", { agentHandoffTargets: [vendas] });
    expect(await targetsOf(org, nova)).toEqual([vendas]);
    // The operator can read it but cannot edit it.
    const refused = await call(patchAgent, { method: "PATCH", cookie: operator, params: { id: recepcao }, body: { agentHandoffTargets: [] } });
    expect([refused.status, refused.code]).toEqual([403, "forbidden"]);
    expect(await targetsOf(org, recepcao)).toEqual([agenda]);
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets: [] } })).data).toMatchObject({ agentHandoffTargets: [] });
  });

  it("Rejects the same agent, an unknown agent, and an agent from another organization with readable errors and saves none", async () => {
    const recepcao = await newAgent(owner, "Recepção B");
    const vendas = await newAgent(owner, "Vendas B");
    const intruso = await newAgent(otherOwner, "Intruso");
    await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets: [vendas] } });

    const cases: unknown[][] = [[recepcao], [vendas, recepcao], ["00000000-0000-4000-8000-000000000000"], [intruso], [vendas, intruso]];
    for (const agentHandoffTargets of cases) {
      const result = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets } });
      expect([result.status, result.code]).toEqual([400, "handoff_target_invalid"]);
    }
    expect(await targetsOf(org, recepcao)).toEqual([vendas]);
    const onCreate = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Nova B", engine: "simulated", agentHandoffTargets: [intruso] } });
    expect([onCreate.status, onCreate.code]).toEqual([400, "handoff_target_invalid"]);
    // A value that is not an ID also fails validation with a reason.
    const malformed = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets: ["vendas"] } });
    expect([malformed.status, malformed.code]).toEqual([400, "validation_error"]);
    // A different organization cannot select this organization's agent.
    const reverse = await call(patchAgent, { method: "PATCH", cookie: otherOwner, params: { id: intruso }, body: { agentHandoffTargets: [vendas] } });
    expect([reverse.status, reverse.code]).toEqual([400, "handoff_target_invalid"]);
    expect(await targetsOf(otherOrg, intruso)).toEqual([]);
  });

  it("Deleting a target in the panel removes its ID and leaves the referring agent editable", async () => {
    const recepcao = await newAgent(owner, "Recepção C");
    const vendas = await newAgent(owner, "Vendas C");
    const agenda = await newAgent(owner, "Agenda C");
    await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets: [vendas, agenda] } });
    await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: agenda }, body: { agentHandoffTargets: [vendas] } });
    // An agent from another organization carrying this ID is normally impossible. Insert it with the trigger
    // disabled to verify deletion cleanup stays scoped to the deleted agent's organization.
    const intruso = await newAgent(otherOwner, "Intruso C");
    await forceHandoffTargets(schemaOwner, intruso, [vendas]);

    expect((await call(deleteAgent, { method: "DELETE", cookie: owner, params: { id: vendas } })).status).toBe(200);
    expect(await targetsOf(org, recepcao)).toEqual([agenda]);
    expect(await targetsOf(org, agenda)).toEqual([]);
    expect(await targetsOf(otherOrg, intruso)).toEqual([vendas]);

    const renamed = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { name: "Recepção C2" } });
    expect([renamed.status, renamed.data]).toMatchObject([200, { name: "Recepção C2", agentHandoffTargets: [agenda] }]);
    const both = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: agenda }, body: { name: "Agenda C2", agentHandoffTargets: [recepcao] } });
    expect([both.status, both.data]).toMatchObject([200, { agentHandoffTargets: [recepcao] }]);
  });
  it("System deletion bypasses row isolation but cleans up only the deleted agent's organization", async () => {
    const recepcao = await newAgent(owner, "Recepção D");
    const vendas = await newAgent(owner, "Vendas D");
    await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets: [vendas] } });
    const intruso = await newAgent(otherOwner, "Intruso D");
    await forceHandoffTargets(schemaOwner, intruso, [vendas]);
    await withSystem(panel.app, (q) => q.exec("delete from agents where id = $1", [vendas]));
    expect(await targetsOf(org, recepcao)).toEqual([]);
    expect(await targetsOf(otherOrg, intruso)).toEqual([vendas]);
  });

  it("Deleting two targets in one statement removes both and preserves the order of the rest (PR 306 caveat)", async () => {
    const recepcao = await newAgent(owner, "Recepção E");
    const vendas = await newAgent(owner, "Vendas E");
    const agenda = await newAgent(owner, "Agenda E");
    const suporte = await newAgent(owner, "Suporte E");
    const triagem = await newAgent(owner, "Triagem E");
    await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: recepcao }, body: { agentHandoffTargets: [vendas, suporte, agenda] } });
    await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: triagem }, body: { agentHandoffTargets: [agenda, vendas] } });
    // Previously, cleaning up Vendas left Agenda, which was already deleted, in the list, and validation
    // returned `check_violation`.
    expect(await withOrg(panel.app, org, (q) => q.exec("delete from agents where id = any($1::uuid[])", [[vendas, agenda]]))).toBe(2);
    expect(await targetsOf(org, recepcao)).toEqual([suporte]);
    expect(await targetsOf(org, triagem)).toEqual([]);
    // Repeat through the system path with the list owner in the same statement.
    const outro = await newAgent(owner, "Outro E");
    await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: suporte }, body: { agentHandoffTargets: [outro, recepcao] } });
    await withSystem(panel.app, (q) => q.exec("delete from agents where id = any($1::uuid[])", [[outro, recepcao, triagem]]));
    expect(await targetsOf(org, suporte)).toEqual([]);
  });
});

/** Find a database session waiting on a lock in a query containing `text`. */
async function someoneWaitsOn(text: string, timeoutMs = 3000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    // Use the application role shared by both transactions because only it can read their query text.
    const waiting = await withOrg(panel.app, org, (q) =>
      q.one<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and position($1 in query) > 0", [text]),
    );
    if ((waiting?.n ?? 0) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

describe("a corrida entre marcar um destino e apagá-lo (ressalva do PR 306)", () => {
  it("Keeps a validated target locked until the write finishes, after which deletion removes it from the list", async () => {
    const recepcao = await newAgent(owner, "Recepção F");
    const vendas = await newAgent(owner, "Vendas F");
    let release: () => void = () => undefined;
    let checked: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const didCheck = new Promise<void>((resolve) => (checked = resolve));
    // Write the agent as the route does: validate destinations, then save. Delete a target concurrently
    // between those steps.
    const saving = withOrg(panel.app, org, async (q) => {
      await requireHandoffTargets(q, recepcao, [vendas]);
      checked();
      await held;
      await q.exec("update agents set agent_handoff_targets = $2 where id = $1", [recepcao, [vendas]]);
    });
    await didCheck;
    const deleting = call(deleteAgent, { method: "DELETE", cookie: owner, params: { id: vendas } });
    try {
      // With the lock, deletion waits for the write. Without it, deletion happens first and the write fails
      // with a raw `check_violation` error.
      expect(await someoneWaitsOn("delete from agents")).toBe(true);
    } finally {
      release();
    }
    await saving;
    expect((await deleting).status).toBe(200);
    // Deletion followed the write and cleanup removed the destination from the list.
    expect(await targetsOf(org, recepcao)).toEqual([]);
  });
});
