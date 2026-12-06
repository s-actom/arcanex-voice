// Matching session configuration check (slice 7b, section 5.4 of docs/specs/2026-11-21-testes-do-agente.md).
// For the same agent, inbound calls and agent tests differ only in `mode`. Both use `session-config.ts`. If
// either starts assembling an extra tool, omitting the notice, or using another voice source, agent tests no
// longer represent calls and this check fails.
// Scope: an incoming phone call at startup with phone memory off. A test has no number. With memory on, the
// call adds a block the test cannot include. Outbound calls without greetings, callbacks, and segments after
// a handoff or returning transfer build their configuration differently and are outside this check.
import { withOrg } from "@deskvoice/core";
import type { VoiceEngine, VoiceSessionConfig } from "@deskvoice/voice-engine";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { putSetting } from "../../../packages/tools/test/helpers";
import { startAgentTest } from "./agent-test";
import { startCallSession } from "./call-session";
import { RECORDING_NOTICE_SETTING } from "./session-config";
import { createAgent, createCall, createOrganization, kindsOf, manualEngine, manualTransport, sessionHarness, setHandoffTargets } from "./testing/db";
import { waitFor } from "./testing/helpers";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const ENGINE = "manual";

async function lia(label: string, notice?: string) {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, {
    name: "Lia",
    engine: ENGINE,
    instructions: "Você é a Lia, da recepção da Clínica Bem Viver.",
    greeting: "  Clínica Bem Viver, bom dia. Aqui é a Lia.  ",
    // Both sessions have `transfer_to_human`. Phone calls can transfer, and agent tests offer the tool to
    // record the request. `no_such_tool` is not installed and is absent from both.
    tools: ["create_task", "notify_human", "transfer_to_human", "end_call", "no_such_tool"],
    transferTo: "+5511999990000",
    vocabulary: ["limpeza de pele", "Bem Viver"],
    listeningEnvironment: "noisy",
    language: "pt-BR",
  });
  await withOrg(app, organizationId, (q) => q.exec("update agents set voice_id = 'marin' where id = $1", [agentId]));
  if (notice !== undefined) await putSetting(app, organizationId, RECORDING_NOTICE_SETTING, notice, false);
  const test = await withOrg(app, organizationId, (q) =>
    q.one<{ id: string }>("insert into agent_tests (organization_id, agent_id, name, turns) values ($1, $2, 'Teste', $3) returning id", [
      organizationId,
      agentId,
      JSON.stringify([{ user: "Oi.", expect: { tools: [], says: [] } }]),
    ]),
  );
  if (!test) throw new Error("test not created");
  return { organizationId, agentId, testId: test.id };
}

/** Engine configuration for the incoming call. */
async function callConfig(organizationId: string, agentId: string): Promise<VoiceSessionConfig> {
  const manual = manualEngine({ id: ENGINE, keyless: true });
  const harness = await sessionHarness(app, [manual.engine]);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now(), "inbound");
  const transport = manualTransport();
  const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
  await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
  transport.callerHangup();
  await session.done;
  await harness.approvals.close();
  const config = manual.configs[0];
  if (!config) throw new Error("the call did not open the engine");
  return config;
}

/** Engine configuration for the agent test. The engine saves it and then refuses to start. */
async function testConfig(organizationId: string, testId: string): Promise<VoiceSessionConfig> {
  const manual = manualEngine({ id: ENGINE, keyless: true, connectError: "guardou a configuração" });
  const engine: VoiceEngine = { ...manual.engine, textMode: true };
  const harness = await sessionHarness(app, [engine]);
  const started = await startAgentTest({ db: app, clock: harness.clock, engines: new Map([[ENGINE, engine]]), tools: harness.deps.tools, schedule: harness.timers.schedule }, { organizationId, testId });
  if (!("runId" in started)) throw new Error(`${started.code}: ${started.message}`);
  await started.done;
  await harness.approvals.close();
  const config = manual.configs[0];
  if (!config) throw new Error("the test did not open the engine");
  return config;
}

describe("a call and a test for the same agent open the same session configuration", { timeout: 60_000 }, () => {
  it("differs only in `mode`, with the same instructions, default recording notice, tools, voice, language, vocabulary, and environment", async () => {
    const { organizationId, agentId, testId } = await lia("session-config-same-default");
    const call = await callConfig(organizationId, agentId);
    const test = await testConfig(organizationId, testId);
    expect(call.mode).toBeUndefined();
    expect(test).toEqual({ ...call, mode: "text" });
    // The compared configurations contain the opening notice, tools, and other settings.
    expect(call.greeting).toBe("Esta ligação é atendida por uma assistente virtual e a conversa fica registrada. Clínica Bem Viver, bom dia. Aqui é a Lia.");
    expect(call.tools.map((tool) => tool.name)).toEqual(["create_task", "notify_human", "transfer_to_human", "end_call"]);
    expect(call).toMatchObject({ voiceId: "marin", language: "pt-BR", vocabulary: ["limpeza de pele", "Bem Viver"], listeningEnvironment: "noisy" });
  });

  it("with a handoff destination, both include the instruction list and `transfer_to_agent`", async () => {
    const { organizationId, agentId, testId } = await lia("session-config-same-handoff");
    const scheduling = await createAgent(app, organizationId, { name: "Agendamento", roleLabel: "marca e remarca horários", engine: ENGINE });
    expect(await setHandoffTargets(app, agentId, [scheduling])).toBe(1);
    const call = await callConfig(organizationId, agentId);
    const test = await testConfig(organizationId, testId);
    expect(test).toEqual({ ...call, mode: "text" });
    expect(call.instructions).toContain("- Agendamento (marca e remarca horários)");
    expect(call.tools.map((tool) => tool.name)).toContain("transfer_to_agent");
  });

  it("both sessions open with the operator's custom recording notice", async () => {
    const { organizationId, agentId, testId } = await lia("session-config-same-notice", "  Ligação gravada pela Clínica Bem Viver.  ");
    const call = await callConfig(organizationId, agentId);
    const test = await testConfig(organizationId, testId);
    expect(test).toEqual({ ...call, mode: "text" });
    expect(call.greeting).toBe("Ligação gravada pela Clínica Bem Viver. Clínica Bem Viver, bom dia. Aqui é a Lia.");
  });
});
