<a name="adicionar-um-motor-de-voz"></a>

# Add a voice engine

A voice engine sends caller audio to an AI model, returns the agent's speech, and signals when
the model requests a tool. The foundation included `simulated`, `gemini-live`, and
`openai-realtime`. To add an engine, put one file in `packages/voice-engine/src/engines/`.
The loader discovers it by directory.

If you use a coding assistant, invoke `deskvoice-motor-de-voz`.

<a name="dois-tipos-de-motor"></a>

## Engine types

| Type | How it works | Reference |
|---|---|---|
| Direct voice | One model listens and speaks, as in Gemini Live and OpenAI Realtime | `packages/voice-engine/src/engines/` |
| Pipeline | Speech-to-text, a text model, and text-to-speech | [Pipeline design](../specs/2026-11-17-motor-de-voz-em-pipeline.md) |

Both implement the same engine interface. A pipeline coordinates three services and presents
one session to the rest of the system. Discuss a new pipeline design in an issue before coding.

<a name="o-contrato"></a>

## Engine contract

```ts
interface VoiceEngine {
  id: string;            // identifier recorded on the agent and call
  label: string;         // display name in the panel
  provider: string;      // audio processor, such as "google" or "openai"; "none" for local processing
  processingLocation: ProcessingLocation;
  voices?: readonly EngineVoice[]; // voices offered in the agent settings
  defaultVoice?: string; // used if the agent has no selection; must be listed in voices
  pricing: EnginePricing;
  connect(config: VoiceSessionConfig, apiKey: string): Promise<VoiceSession>;
}

interface VoiceSessionConfig {
  instructions: string;
  greeting?: string;     // the agent speaks first when this is set
  voiceId?: string;
  language: string;      // BCP 47, for example "pt-BR"
  tools: ToolSpec[];     // names, descriptions, and JSON Schema parameters
}

interface VoiceSession {
  on(event, handler): void;
  sendAudio(pcm16_8k: Buffer): void; // caller audio
  sendToolResult(id: string, result: unknown): void;
  say(text: string): void;           // ask the engine to speak this content
  close(): Promise<void>;
}
```

| Session event | When | What the rest of the system does |
|---|---|---|
| `audio` | The agent produces a chunk of speech | Send the audio to the caller |
| `transcript` | Caller or agent speech is transcribed | Record it in the timeline |
| `toolCall` | The model requests a tool | Validate and run the tool, then return the result with `sendToolResult` |
| `interrupted` | The caller speaks over the agent | Discard audio that has not gone out yet |
| `usage` | The provider reports seconds or tokens | Calculate cost |
| `error` | An error occurs | Record the error |
| `closed` | The session ends with a reason | End the call or handle the failure |

Read the package interfaces when you implement an engine. The declarations above are a summary.

<a name="a-regra-do-áudio"></a>

## Audio format

The bridge and engine exchange **mono PCM16 at 8 kHz** in both directions. If the provider uses
16 or 24 kHz, convert caller audio from 8 kHz before sending it. Convert provider audio back to
8 kHz before emitting `audio`. Use the shared `resample` function. The `audio` event accepts
arbitrary chunk sizes. The telephony bridge splits chunks into frames.

<a name="o-que-um-motor-precisa-fazer-bem"></a>

## Required behavior

<a name="1-abrir-a-sessão-ou-falhar-com-clareza"></a>

### 1. Connect or report a clear failure

Return a ready session from `connect` or throw an error with the reason, such as a rejected key,
missing model, or reached limit. The call handler uses that reason to refuse the call with
feedback instead of leaving the caller in silence.

<a name="2-falar-primeiro-quando-há-saudação"></a>

### 2. Speak first if a greeting is set

When `greeting` is present, play it to start the call. A silent greeting can make the caller hang up.

<a name="3-dizer-exatamente-o-que-say-pede"></a>

### 3. Preserve the wording passed to `say`

`say` plays required messages, including the recording notice, a failure apology, or a request
to wait while a tool runs. The engine speaks that content without paraphrasing it.

<a name="4-tratar-a-interrupção"></a>

### 4. Handle interruptions

Emit `interrupted` as soon as the caller talks over the agent. This lets the call handler clear
pending audio so both sides can carry on.

<a name="5-passar-as-ferramentas-e-devolver-os-resultados"></a>

### 5. Translate tool specs and return tool results

Translate each spec in `tools` from JSON Schema to the provider's expected format. Emit
`toolCall` with an identifier when the model asks to use one. Use the same identifier when
`sendToolResult` provides the result.

<a name="6-informar-o-uso"></a>

### 6. Report usage

Emit `usage` from the provider's report. Without it, Arcanex Voice cannot measure call cost or
enforce the agent's cost cap.

<a name="7-fechar-sempre-avisando"></a>

### 7. Emit a closing reason

End each session with `closed` and a reason, including a dropped provider connection. The call
handler uses this to play a warning tone, transfer or end the call, and log the failure.

<a name="preço"></a>

## Pricing

Declare the engine's rates in `pricing`. Arcanex Voice applies the rates to reported usage to
estimate call cost. Use public provider pricing, cite the source and date in the PR, and leave
the date of your last check in the code. State when the price is unavailable.

<a name="onde-o-áudio-é-processado"></a>

## Processing location

The Settings screen tells operators where call audio is processed. Set `processingLocation` to:

- `{ kind: "this-server" }` when nothing leaves the installation, as with the simulated engine.
- `{ kind: "undeclared" }` when the provider does not publish a location. The panel displays that status.
- `{ kind: "country", country, source: { url, checkedOn } }` for a country the provider names.
  Supply the source and date checked. A country without them does not compile.

<a name="vozes"></a>

## Voice options

`voices` feeds the agent's voice picker. `defaultVoice` applies if no voice is selected. Use the
provider's exact voice name for `id` and use the original documented descriptor in `style`, such
as "Warm" or "Firm". Set `recommended: true` when the provider recommends it. The panel
localizes that label. Cite the voice list and date in the PR.

<a name="o-teste-de-contrato"></a>

## Contract tests

Repository tests use a mock provider bound to port `0`, without contacting a live provider.
Follow the tests for `gemini-live` and `openai-realtime`. Use a test clock and cover:

1. The connection sends the provider's expected configuration.
2. The caller's audio reaches the mock server in its expected format.
3. Provider audio reaches the `audio` event at 8 kHz.
4. A provider tool request becomes `toolCall` and the result goes back to the server.
5. An unexpected disconnect produces `closed` with a reason.

<a name="implemente-contra-a-documentação-atual"></a>

## Provider documentation

Use the provider's current official documentation. Real-time voice interfaces change often.
Include the URL and date you used in the PR.

<a name="antes-de-abrir-o-pr"></a>

## Before opening the PR

```bash
pnpm verify
```

- [ ] Report whether you tested a real key on a real call.
- [ ] Confirm the agent speaks first when a greeting is set.
- [ ] Test interrupting the agent.
- [ ] Check that `say` speaks the requested content.
- [ ] Compare timeline cost with the provider's reported cost.
- [ ] Verify a mid-call disconnect produces a warning tone and records the failure.
- [ ] Test Brazilian Portuguese speech and name the voice in the PR.
- [ ] Cite the price source and date in the PR.

New engines are experimental until tested on real calls.

<a name="chave-do-provedor"></a>

## Provider key

Operators enter the key in the panel. Arcanex Voice encrypts it and passes it into `connect`.
Use that parameter as the only source of the key. If the provider also needs a region or
project ID, support those settings in the panel and tell the operator what to enter in the PR.

<a name="motores-candidatos"></a>

## Candidate engines

A candidate is an evaluation request. These notes describe published source information on the
date listed. They do not indicate availability in Arcanex Voice or commit to implementation.

### PersonaPlex (NVIDIA)

`nvidia/personaplex-7b-v1` is a full-duplex direct voice model. It was requested in upstream
issue #180. A local GPU would incur added cost, so the project owner must decide before any
implementation starts.

- **GPU.** The model card lists NVIDIA Ampere (A100) and Hopper (H100) on Linux, and reports a
  test on an 80 GB NVIDIA A100. The model card and repository give no minimum VRAM requirement.
  The repository provides `--cpu-offload` without specifying its minimum GPU memory. Sources
  read November 23, 2026. [Model card](https://huggingface.co/nvidia/personaplex-7b-v1), [repository](https://github.com/NVIDIA/personaplex)
- **Weights license.** NVIDIA Open Model License Agreement. Downloading requires signing in to
  Hugging Face and accepting the terms. The model card separately lists CC-BY-4.0 for the base
  model `kyutai/moshiko-pytorch-bf16`. Sources read November 23, 2026. [Model card](https://huggingface.co/nvidia/personaplex-7b-v1), [license](https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/)
- **Code license.** MIT, in `LICENSE-MIT`. Source read November 23, 2026. [Repository](https://github.com/NVIDIA/personaplex)
- **Language.** The model card documents English speech in and out. Brazilian Portuguese
  support was unverified. Source read November 23, 2026. [Model card](https://huggingface.co/nvidia/personaplex-7b-v1)
- **Local service.** The repository shows a server on `localhost:8998` using weights downloaded
  from Hugging Face and lists no paid API. Sources read November 23, 2026. [Repository](https://github.com/NVIDIA/personaplex), [model card](https://huggingface.co/nvidia/personaplex-7b-v1)

<a name="documentos-relacionados"></a>

## Related documents

- [Decision 0002](../decisions/0002-asterisk-e-audiosocket.md) explains the audio format and shared interface.
- [One file per component](../doctrine/um-arquivo-por-peca.md) explains directory discovery.
- [Costs](custos.md) explains how usage becomes an estimate.
