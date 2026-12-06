// Language of "ainda está aí?" (Vapi slice 9, follow-up DESA-392, DESA-517). The guard chooses the phrase in
// the agent's language (`IDLE_ASK[spokenLanguageOf(language)]` in `caller-idle.ts`). Real engines call a
// mock server so the test can inspect provider-bound text. The request to speak verbatim wraps the localized
// phrase and never sends pt-BR copy.
import { encryptSecret, spokenLanguageOf } from "@deskvoice/core";
import type { VoiceEngine } from "@deskvoice/voice-engine";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { putSetting } from "../../../packages/tools/test/helpers";
import geminiLive from "../../../packages/voice-engine/src/engines/gemini-live";
import openaiRealtime from "../../../packages/voice-engine/src/engines/openai-realtime";
import { startFakeProvider } from "../../../packages/voice-engine/src/testing/fake-provider";
import { IDLE_ASK, IDLE_FIRST_MS } from "./caller-idle";
import { startCallSession } from "./call-session";
import { engineKeySetting } from "./session-config";
import { createAgent, createCall, createOrganization, kindsOf, manualTransport, secretKey, sessionHarness, type SessionHarness } from "./testing/db";
import { waitFor } from "./testing/helpers";

const { app, owner } = openTestDbs();
let harness: SessionHarness | undefined;
let fake: Awaited<ReturnType<typeof startFakeProvider>>;

beforeEach(async () => {
  fake = await startFakeProvider();
});
afterEach(async () => {
  await harness?.approvals.close();
  harness = undefined;
  await fake.stop();
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

type Message = Record<string, unknown>;
/** Verbatim speech request for both engines using the session language. */
const literal = (language: string, text: string): string => `Say exactly the following to the caller, in ${language}, without adding anything: "${text}"`;

interface Provider {
  engine: VoiceEngine;
  /** Session startup from the fake server's perspective. */
  open(): Promise<void>;
  /** 20 ms de fala do agente, como o provedor manda. */
  speak(): void;
  /** Extract text if the engine's provider message asks the agent to speak. */
  spoken(message: Message): string | undefined;
}

const providers: Record<"openai-realtime" | "gemini-live", () => Provider> = {
  "openai-realtime": () => ({
    engine: { ...openaiRealtime, connect: (config, apiKey) => openaiRealtime.connect(config, apiKey, { baseUrl: fake.url, model: "modelo-x" }) },
    async open() {
      await fake.waitFor((message) => message.type === "session.update");
      fake.send({ type: "session.updated", session: {} });
    },
    speak() {
      // 160 bytes de μ-law a 8 kHz: 20 ms. A resposta acaba logo, e a fila de falas anda.
      fake.send({ type: "response.output_audio.delta", delta: Buffer.alloc(160, 0xff).toString("base64") });
      for (let done = 0; done < 3; done++) fake.send({ type: "response.done", response: {} });
    },
    spoken: (message) => (message.type === "response.create" ? ((message.response as { instructions?: string } | undefined)?.instructions ?? undefined) : undefined),
  }),
  "gemini-live": () => ({
    engine: { ...geminiLive, connect: (config, apiKey) => geminiLive.connect(config, apiKey, { baseUrl: fake.url, model: "modelo-x" }) },
    async open() {
      await fake.waitFor((message) => "setup" in message);
      fake.send({ setupComplete: {} });
    },
    speak() {
      // 960 bytes de PCM a 24 kHz: 20 ms.
      fake.send({ serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(960).toString("base64"), mimeType: "audio/pcm;rate=24000" } }] } } });
      fake.send({ serverContent: { turnComplete: true } });
    },
    spoken: (message) => (message.realtimeInput as { text?: string } | undefined)?.text,
  }),
};

describe("idle prompts when the agent uses a different language", { timeout: 120_000 }, () => {
  it.each([
    ["openai-realtime", "en"],
    ["openai-realtime", "es"],
    ["gemini-live", "en"],
    ["gemini-live", "es"],
  ] as const)("%s, agent in %s: sends the agent-language phrase wrapped as speech to say verbatim, without a pt-BR phrase", async (engineId, language) => {
    const provider = providers[engineId]();
    const spoken = spokenLanguageOf(language);
    const organizationId = await createOrganization(app, `caller-idle-${engineId}-${language}`);
    const agentId = await createAgent(app, organizationId, { engine: engineId, language, greeting: language === "en" ? "Good morning." : "Buenos días." });
    await putSetting(app, organizationId, engineKeySetting(engineId), encryptSecret("sk-teste", secretKey));
    await harness?.approvals.close();
    harness = await sessionHarness(app, [provider.engine]);
    const callId = await createCall(app, organizationId, agentId, harness.clock.now());
    const transport = manualTransport();
    const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
    await provider.open();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");

    // Provider-bound text sent for the agent to speak from call start to now.
    const asked: string[] = [];
    const ask = fake.waitFor((message) => {
      const text = provider.spoken(message);
      if (text !== undefined) asked.push(text);
      return text?.includes(IDLE_ASK[spoken]) ?? false;
    });
    // The agent speaks for 20 ms and the caller stays silent.
    provider.speak();
    await waitFor(() => harness?.timers.held().includes(20 + IDLE_FIRST_MS) ?? false, "the caller idle guard to arm");
    harness.clock.advance(20 + IDLE_FIRST_MS);
    expect(harness.timers.fire(20 + IDLE_FIRST_MS)).toBe(1);
    await ask;
    await waitFor(async () => (await kindsOf(app, callId)).includes("caller_idle"), "the caller_idle event");

    // The provider gets the agent's localized phrase inside a verbatim speech request, without a standalone
    // phrase.
    expect(asked.filter((text) => text.includes(IDLE_ASK[spoken]))).toEqual([literal(language, IDLE_ASK[spoken])]);
    expect(asked).not.toContain(IDLE_ASK[spoken]);
    // The pt-BR phrase is never sent, even wrapped.
    expect(asked.some((text) => text.includes(IDLE_ASK["pt-BR"]))).toBe(false);

    transport.callerHangup();
    expect(await session.done).toMatchObject({ endReason: "caller_hangup" });
  });
});
