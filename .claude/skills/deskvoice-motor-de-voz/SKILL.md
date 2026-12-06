---
name: deskvoice-motor-de-voz
description: "Integrate or change an Arcanex Voice speech engine, including Gemini Live, OpenAI Realtime, simulated, or a pipeline. Use one file per engine, follow the VoiceEngine contract, keep PCM16 at 8 kHz at the telephony edge, test with a mock server, and cite pricing."
---

# Add a voice engine

Put the engine in one file under `packages/voice-engine/src/engines/` and export a `VoiceEngine`
as the default. `loadEngines()` discovers engines by directory and fails on an invalid export
or duplicate `id`.

## 1. Check the contract

Read `packages/voice-engine/src/types.ts` before writing. If the example and the source differ,
use the source.

```ts
interface VoiceEngine {
  id: string;            // "gemini-live": é o valor gravado em agents.engine
  label: string;         // nome mostrado no painel
  provider: string;      // quem processa o áudio: "google", "openai"; "none" se nada sai do servidor
  // Onde o áudio é processado. País só com fonte; provedor que não publica é "undeclared", nunca um palpite.
  processingLocation: { kind: "this-server" } | { kind: "undeclared" }
    | { kind: "country"; country: string; source: { url: string; checkedOn: string } };
  voices?: readonly { id: string; style?: string; recommended?: boolean }[];  // nome exato no provedor;
  defaultVoice?: string; // style só com o descritor da documentação dele; a tela escreve "recomendada"
  keyless?: boolean;     // true só para motor que não precisa de chave (o simulado)
  pricing: EnginePricing;
  connect(config: VoiceSessionConfig, apiKey: string): Promise<VoiceSession>;
  // Confere a chave sem abrir sessão e sem gastar (ex.: GET do modelo na API HTTP). Nunca lança.
  checkKey(apiKey: string, options?: KeyCheckOptions): Promise<KeyCheck>;
}
interface VoiceSessionConfig { instructions: string; greeting?: string; voiceId?: string; language: string; tools: ToolSpec[] }
interface VoiceSession {
  on<K extends keyof VoiceSessionEvents>(event: K, handler: VoiceSessionEvents[K]): void;
  sendAudio(pcm16_8k: Buffer): void;                  // áudio de quem ligou
  sendToolResult(id: string, result: unknown): void;
  say(text: string): void;                            // fala pedida pelo sistema (aviso de gravação, desculpa)
  closeCallerTurn(): void;                            // a guarda do silêncio pede o fim do turno de quem ligou
  guide?(text: string): void;                         // contexto para o agente, que nunca vira fala (seção 2.1)
  close(): Promise<void>;
}
interface VoiceSessionEvents {
  audio(pcm16_8k: Buffer): void;                      // fala do agente
  transcript(turn: { speaker: "user" | "agent"; text: string }): void;
  toolCall(call: { id: string; name: string; args: unknown }): void;
  interrupted(): void;                                // a pessoa falou por cima
  usage(usage: Usage): void;
  error(error: Error): void;
  closed(reason: string): void;
}
```

## 2. Follow the session contract

- Use PCM16 mono at 8 kHz in both directions at the AudioSocket edge. Convert any provider-specific
  sample rate or format inside the engine using `resample(pcm16, fromHz, toHz)` from `../resample`.
- Resolve `connect` only once the session can receive audio. Reject an invalid key or refused
  connection so the call can be refused with a reason before it is answered.
- On a failure during the call, emit `error` followed by `closed`. `apps/voice` uses that
  sequence to speak a fallback, transfer or end the call, and record `engine_failed`.
- Make `close()` idempotent and avoid emitting `error` during close.
- Speak first when `greeting` is present.
- Emit `interrupted` when the caller speaks over the agent so playback can drop queued audio.
- Emit `usage` for cost calculation and cost ceiling enforcement.
- Validate provider messages with Zod. Ignore malformed messages without closing the session.
- Accept `apiKey` as a parameter. Do not read environment variables or the database for it.
- Implement `checkKey` without opening a voice session or incurring a charge. Choose the cheapest
  request that verifies the key and access to the model used by `connect`. Both existing providers
  read the model with `checkKeyOverHttp` from `../key-check`. Map responses to `KeyCheckResult`.
  Keyless engines return `not_needed`. Cite the documentation and date as you do for pricing.
- Avoid direct reads of the clock.

### 2.1 Optional agent guidance with `guide`

`guide(text)` gives the agent context from a live analyst without generating speech by itself.
See section 3.3 of `docs/specs/2026-11-17-analistas-ao-vivo.md`.

- Declare `guide` only if the provider documents a way to add context without requesting a
  reply or interrupting current speech. When the method is absent, the caller records the lack
  of guidance support. See the opening comment in the Gemini Live engine.
- Keep guidance out of `say` and avoid requesting a reply, such as with OpenAI's `response.create`.
  The next reply uses the context in the normal conversation flow.
- If a reply is in progress, wait for it to finish and deliver queued guidance in order, before
  the next queued reply. A provider `error` that releases the reply queue also releases guidance.
- Send nothing after `close`.
- Cite the provider page and date in the opening comment. Identify behavior that you have not
  verified against the live server.
- With a mock server, verify a single context item and no reply request, and verify three guidance
  items arrive in order after the active reply. Use `vi.spyOn(session, "say")` to fail the test
  if `guide` calls `say`. In the simulated engine, `{ sayGuided: { guided, unguided } }` speaks
  `guided` only when guidance arrived since the previous step.

For WebSockets, use `SessionEmitter` from `../emitter` for events and `openProviderSocket` from
`../provider-socket` for the connection and closing contract.

## 3. Implement the engine

1. Read `engines/openai-realtime.ts` or `engines/gemini-live.ts` and its test in full.
   `simulated.ts` demonstrates the contract without a network.
2. Check the provider's current official documentation. In the opening comment, list the pages
   you used and say what remains unverified against the live server.
3. Create `packages/voice-engine/src/engines/<id>.ts` with `export default`.
4. Send `instructions`, `voiceId`, `language`, and `tools` when opening the session. Convert
   input and output audio. Emit `toolCall` and send the tool result with the same `id`.
   Emit transcripts by turn and consumption in `usage`.
5. Add pricing and a contract test.

## 4. Record pricing and the source

```ts
pricing: {
  centsPerMinute?: number,               // provedor que cobra por tempo
  centsPerMillionInputTokens?: number,   // provedor que cobra por token de áudio
  centsPerMillionOutputTokens?: number,
  checkedOn: "AAAA-MM-DD",               // o dia em que VOCÊ abriu a página de preços
  source: "https://...",                 // a página
}
```

Use US cents and include `checkedOn` and `source`. Record the price you read on that date.
If two rates could apply, use the higher one to avoid exceeding a customer's ceiling.
`estimateCostCents(pricing, usage)` calculates the estimate.

## 5. Test against a mock server

Put `<id>.test.ts` beside the engine. Bind a mock WebSocket server to port `0` and have it speak
the provider protocol. Use no internet requests or real keys. Cover these cases.

1. The key, model, voice, instructions, and tools arrive in the expected format.
2. `connect` resolves after the server confirmation. With `greeting`, the agent speaks first.
3. Caller audio is converted to the provider's rate.
4. Received speech becomes 8 kHz `audio`. Transcripts are emitted by turn.
5. The tool request becomes `toolCall`. The result uses the same `id`.
6. The engine emits `interrupted` on interruption.
7. The engine ignores malformed messages.
8. A dropped socket emits `error` and then `closed`.
9. Calling `close()` twice produces no error.
10. A refused connection rejects `connect`.
11. Use `../testing/fake-http` to test every `checkKey` result, the key header, and the timeout.

```bash
pnpm vitest run --project unit packages/voice-engine
pnpm vitest run --project unit apps/voice     # a chamada simulada continua inteira
pnpm verify
```

Remove rate conversion or failure handling, verify the relevant test fails, then restore it.

## 6. Report live verification in the pull request

The mock test exercises your implementation of the protocol. State whether you used a real key,
how many calls you made and in which languages, how Brazilian Portuguese sounded, and how long
the first response took. If no real key was used, say so. A maintainer tests before merge.

## 7. Before opening the pull request

- [ ] The PR touches only the engine file and its test.
- [ ] Pricing includes `checkedOn` and `source`.
- [ ] The opening comment cites the documentation and unverified behavior.
- [ ] Adapted third-party code is credited in [CREDITS.md](../../../CREDITS.md).
- [ ] The fragment in `.changes/` uses `impact: new_capability` and `section: added`.

Use `deskvoice-contribuir` for the PR workflow.
