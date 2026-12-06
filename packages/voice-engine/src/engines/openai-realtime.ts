/**
 * Motor OpenAI Realtime, por WebSocket.
 *
 * Documentação oficial consultada em 2026-11-10:
 *   - https://developers.openai.com/api/docs/api-reference/realtime  (URL, autenticação, session.update, formatos de áudio, vozes, eventos do cliente)
 *   - https://developers.openai.com/api/reference/resources/realtime/server-events  (eventos do servidor e seus campos)
 *   - https://developers.openai.com/api/docs/guides/realtime-conversations  (áudio, chamada de função, interrupção)
 *   - https://developers.openai.com/api/docs/pricing  (preços)
 *
 * Teste da chave (`checkKey`), consultado em 2026-11-12:
 *   - https://developers.openai.com/api/reference/resources/models/methods/retrieve  (`GET /v1/models/{model}`,
 *     `Authorization: Bearer`; devolve `id`, `object: "model"`, `created`, `owned_by`. Só lê, não gera nada)
 *   - https://developers.openai.com/api/docs/guides/error-codes  (401 chave inválida ou revogada, 403 país não
 *     atendido, 429 que é limite de pedidos OU falta de crédito/teto de gasto, pelo `error.code`, 5xx do lado deles).
 *     O 403 de país não atendido não é defeito da chave: trocar a chave não resolve, então tem resultado próprio.
 *   A página do modelo não cita preço; nenhuma página de preço lista essa chamada.
 *
 * Vocabulário do agente, consultado em 2026-11-13:
 *   - https://developers.openai.com/api/docs/api-reference/realtime  (`RealtimeAudioConfig.input.transcription.prompt`:
 *     para `whisper-1`, lista de palavras-chave; para `gpt-4o-transcribe` e variantes, texto livre). Vale para a
 *     transcrição lateral. O modelo de voz não tem campo de vocabulário: os termos vão também nas `instructions`
 *     (`instructionsWithVocabulary`).
 *   - O `keywords` do guia de transcrição (developers.openai.com/api/docs/guides/realtime-transcription) só aparece
 *     em sessão `type: "transcription"` com `gpt-live-transcribe`. Esta sessão é `type: "realtime"`: não é usado.
 *
 * Ambiente barulhento (`listeningEnvironment: "noisy"`), consultado em 2026-11-14, no formato GA da
 * sessão (`session.type: "realtime"`, campos em `session.audio.input`), que é o deste motor:
 *   - https://developers.openai.com/api/docs/api-reference/realtime  (`RealtimeAudioConfig.input.noise_reduction`:
 *     `{ type: "near_field" | "far_field", strength: 0..1 }`, `strength` padrão 1; `near_field` é microfone perto da boca)
 *   - https://developers.openai.com/api/docs/guides/realtime-vad  (`audio.input.turn_detection` com
 *     `type: "semantic_vad"`, `eagerness: "auto"` (padrão, igual a `medium`), `create_response` e `interrupt_response`)
 *   Não confirmado contra o servidor real: que o servidor aceite os dois juntos sem erro, e o efeito
 *   deles numa ligação com ruído (a bancada da fatia 5 mede).
 *
 * A API aceita G.711 μ-law (`audio/pcmu`, 8 kHz) na entrada e na saída: a ligação não é reamostrada.
 *
 * Não confirmado contra o servidor real (nenhuma chamada com chave foi feita):
 *   - a taxa do `audio/pcmu` não aparece escrita na referência; G.711 é 8 kHz por definição;
 *   - `gpt-4o-mini-transcribe` como modelo de transcrição da fala de quem ligou (está na lista aceita);
 *   - que a leitura do modelo responda 404 a uma chave sem acesso a ele (a página de erros não lista 404);
 *   - se a leitura do modelo chega a conferir crédito: a resposta "aceita" não promete crédito;
 *   - o efeito do `transcription.prompt` no `gpt-4o-mini-transcribe` (a referência só o descreve para
 *     `whisper-1` e `gpt-4o-transcribe`);
 *   - o limite de tamanho do `transcription.prompt` (a referência não publica).
 *
 * Sinal de fala e fim de turno forçado (`callerActivity`, `closeCallerTurn`), consultado em 2026-11-14:
 *   - https://developers.openai.com/api/docs/api-reference/realtime  (`input_audio_buffer.speech_started`,
 *     `conversation.item.input_audio_transcription.delta`, `input_audio_buffer.commit`, `response.create`,
 *     `input_audio_buffer.committed` com `item_id`; a transcrição "runs asynchronously with Response
 *     creation, so this event may come before or after the Response events")
 *   - https://developers.openai.com/api/docs/guides/realtime-vad  (`server_vad`)
 *   Não confirmado contra o servidor real: se a OpenAI emite `input_audio_transcription.delta` antes
 *   do fim do turno (a leitura indica que não; por isso a guarda tem o prazo sem palavras), e se o
 *   `input_audio_buffer.commit` com a detecção de fala do servidor em curso fecha o turno sem erro.
 *   Com resposta em curso ou item já fechado, `closeCallerTurn` não faz nada: o `commit` "will produce
 *   an error if the input audio buffer is empty" (referência), e o servidor já vai responder. Nesse
 *   caso devolve `false` (não agiu), e a resposta lenta que vier conta na latência por turno.
 *
 * Fim da vez de quem ligou (`callerTurnEnded`, a latência por turno): `input_audio_buffer.speech_stopped`,
 * o par de `speech_started` na detecção de fala do servidor (`server_vad`). Consultado em 2026-11-21:
 *   - https://developers.openai.com/api/reference/resources/realtime/server-events
 *     (`audio_end_ms`: "Milliseconds since the session started when speech stopped. This will
 *     correspond to the end of audio sent to the model, and thus includes the
 *     `min_silence_duration_ms` configured in the Session.")
 *   O marco chega depois do silêncio que o provedor espera para decidir que a fala acabou, e esse
 *   silêncio fica fora da conta. O `audio_end_ms` já inclui esse silêncio, então não é lido. O
 *   instante que conta é o da chegada, no relógio de quem mede.
 *
 * Corte da fala interrompida (`played`), consultado em 2026-11-20:
 *   - https://developers.openai.com/api/reference/resources/realtime/client-events
 *     (`conversation.item.truncate` com `item_id`, `content_index: 0` e `audio_end_ms` inteiro; "audio_end_ms
 *     greater than the actual audio duration" dá `error`; o corte apaga do contexto o texto que não foi ouvido)
 *   - https://developers.openai.com/api/reference/resources/realtime/server-events
 *     (`response.output_audio.delta` traz `item_id`)
 *   O motor guarda, por item, em que ms do áudio emitido ele começou; a ponte diz quanto tocou, e o
 *   corte cai no primeiro item que não tocou inteiro. Não confirmado contra o servidor real: que a
 *   duração que o servidor conta para o item bata com os bytes de `audio/pcmu` recebidos (8 por ms).
 *
 * Orientação ao agente (`guide`), consultado em 2026-11-17:
 *   - https://developers.openai.com/api/docs/api-reference/realtime  (`conversation.item.create` com
 *     `{ type: "message", role: "system", content: [{ type: "input_text", text }] }`; o papel `system`
 *     "can be used to provide additional context or instructions to the model" e, "for smaller
 *     updates", é o recomendado no lugar de trocar as instruções)
 *   - https://developers.openai.com/api/docs/guides/realtime-conversations  (a resposta começa por
 *     `response.create`)
 *   Por isso `guide` manda o item e **não** manda `response.create`. Com resposta em curso, o item
 *   espera o `response.done`, para não entrar no meio da fala, e as orientações saem na ordem.
 *   Não confirmado contra o servidor real: que o item sozinho nunca gere resposta (a documentação não
 *   diz isso), e se ele deixa a resposta seguinte mais lenta.
 */
import { z } from "zod";
import { SessionEmitter } from "../emitter";
import { awaitSessionReady, openProviderSocket } from "../provider-socket";
import { pcm16ToUlaw, ulawToPcm16 } from "../resample";
import { echoesTranscriptionPrompt, instructionsWithVocabulary, transcriptionPromptOf, transcriptWords } from "../vocabulary";
import { checkKeyOverHttp } from "../key-check";
import { ANALYSIS_SCHEMA, analysisPrompt } from "../analysis";
import { classifyOptionsFor, classifyOutcomeOverHttp, readClassifyText, transcribeOverHttp } from "../outcome-over-http";
import { OUTCOME_GUESS_SCHEMA, outcomePrompt } from "../outcome";
import type { ClassifyOptions, EnginePricing, KeyCheckResult, RecordingTranscriber, SideUsageLine, Usage, VoiceEngine, VoiceSession } from "../types";

const DEFAULT_BASE_URL = "wss://api.openai.com/v1/realtime";
const DEFAULT_API_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-realtime-2.1";
const DEFAULT_VOICE = "marin";
// Modelo de texto que classifica o desfecho: barato e com saída estruturada (conferido em
// 2026-11-13). O `gpt-5-mini` já tem desligamento marcado, então o padrão é o nano. Trocar de modelo
// é trocar o preço abaixo junto, numa versão: o custo medido só vale para o modelo que ele descreve.
const OUTCOME_MODEL = "gpt-5-nano";
// gpt-5-nano, por milhão de tokens: entrada US$ 0,05, entrada em cache US$ 0,005, saída US$ 0,40
// (a saída inclui o raciocínio, que vem somado em `completion_tokens`).
const OUTCOME_PRICING: EnginePricing = {
  centsPerMillionInputTokens: 5,
  centsPerMillionCachedInputTokens: 0.5,
  centsPerMillionOutputTokens: 40,
  checkedOn: "2026-11-13",
  source: "https://developers.openai.com/api/docs/pricing",
};
// A tabela de preço dos modelos de classificação que este motor cobra: só entra aqui modelo com
// preço conferido na página do provedor. Modelo fora daqui só pode ser pedido com endpoint (o preço
// é do provedor do endpoint); sem endpoint, ele não é aceito ao salvar e, se já estiver gravado, o
// motor usa o modelo de tabela — cobrar sem medir é o que esta tabela existe para impedir.
const OUTCOME_PRICING_BY_MODEL = new Map<string, EnginePricing>([[OUTCOME_MODEL, OUTCOME_PRICING]]);
// Modelo configurado pelo dono e servido por um endpoint (provedor compatível): o projeto não
// conhece a tabela de preço dele, e um centavo inventado seria pior que nenhum. O consumo em tokens
// continua no extrato; o custo fica zero até alguém medir o preço desse modelo.
const OUTCOME_PRICING_UNKNOWN: EnginePricing = {
  centsPerMillionInputTokens: 0,
  centsPerMillionCachedInputTokens: 0,
  centsPerMillionOutputTokens: 0,
  checkedOn: "2026-11-14",
  source: "unmeasured: the price of a configured model is not known to the project",
};
// O modelo que transcreve a fala de quem ligou durante a chamada, e a gravação depois dela.
const TRANSCRIBE_MODEL = "gpt-4o-mini-transcribe";
/**
 * Ambiente barulhento, ponto de partida do desenho (a bancada da fatia 5 pode trocar os valores):
 * redução de ruído de microfone perto da boca, que é o do telefone, e fim de turno pelo sentido
 * (`semantic_vad`), que não espera o ruído acabar. A interrupção de verdade continua com o provedor.
 */
const NOISY_INPUT = {
  noise_reduction: { type: "near_field" },
  turn_detection: { type: "semantic_vad", eagerness: "auto", create_response: true, interrupt_response: true },
} as const;

// gpt-4o-mini-transcribe, na seção "Transcription" da página de preços (conferida em 2026-11-13):
// entrada US$ 1,25 e saída US$ 5,00 por milhão de tokens, e a estimativa de US$ 0,003 por minuto.
// A linha não separa entrada de áudio e de texto: o preço de entrada vale para os dois. O minuto só
// conta quando a resposta não traz o consumo em tokens (`usage.type: "duration"` ou sem `usage`).
const TRANSCRIBE_PRICING: EnginePricing = {
  centsPerMillionInputTokens: 125,
  centsPerMillionOutputTokens: 500,
  centsPerMinute: 0.3,
  checkedOn: "2026-11-13",
  source: "https://developers.openai.com/api/docs/pricing",
};
// "Files can be up to 25 MB", no guia de fala para texto (developers.openai.com/api/docs/guides/speech-to-text,
// conferido em 2026-11-13). Em unidades de mil, o limite menor das duas leituras de "MB".
// Um lado a 8 kHz é 16 kB/s: cerca de 26 minutos.
const TRANSCRIBE_MAX_BYTES = 25_000_000;
// `POST /audio/transcriptions` (referência da API, conferida em 2026-11-13): `text`, e `usage` em
// tokens ou em segundos, conforme o modelo.
const transcriptionBody = z.object({ text: z.string() });
const transcriptionUsage = z.object({ usage: z.object({ type: z.literal("tokens"), input_tokens: z.number(), output_tokens: z.number() }) });
// Vozes do Realtime, conferidas em 2026-11-12 (developers.openai.com, guia de conversas Realtime).
// A documentação recomenda marin e cedar pela qualidade; ela não descreve o estilo de cada uma.
const VOICES = [
  { id: "marin", recommended: true },
  { id: "cedar", recommended: true },
  { id: "alloy" },
  { id: "ash" },
  { id: "ballad" },
  { id: "coral" },
  { id: "echo" },
  { id: "sage" },
  { id: "shimmer" },
  { id: "verse" },
] as const;
const AUDIO_FORMAT = { type: "audio/pcmu" };
// G.711 μ-law a 8 kHz: um byte por amostra, 8 bytes por ms.
const PCMU_BYTES_PER_MS = 8;
// O que chega em `sendAudio`: PCM16 mono a 8 kHz, dois bytes por amostra, 16 bytes por ms.
const PCM16_BYTES_PER_MS = 16;

const responseDoneUsage = z
  .object({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
    input_token_details: z
      .object({
        text_tokens: z.number().optional(),
        audio_tokens: z.number().optional(),
        cached_tokens: z.number().optional(),
        cached_tokens_details: z.object({ text_tokens: z.number().optional(), audio_tokens: z.number().optional() }).nullish(),
      })
      .nullish(),
    output_token_details: z.object({ text_tokens: z.number().optional(), audio_tokens: z.number().optional() }).nullish(),
  })
  .nullish();

// Fora da forma, o `usage` vale como ausente: o texto ainda chega, e o consumo sai estimado.
const transcriptionEventUsage = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("tokens"), input_tokens: z.number(), output_tokens: z.number() }),
    z.object({ type: z.literal("duration"), seconds: z.number() }),
  ])
  .nullish()
  .catch(undefined);

const serverEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.updated") }),
  z.object({ type: z.literal("response.created") }),
  z.object({ type: z.literal("response.output_audio.delta"), item_id: z.string().optional(), delta: z.string() }),
  z.object({ type: z.literal("response.output_audio_transcript.done"), transcript: z.string() }),
  // Sessão em `mode: "text"` (teste do agente, fatia 7b): a fala do agente chega como texto.
  z.object({ type: z.literal("response.output_text.done"), text: z.string() }),
  // O `usage` é o da transcrição, cobrado pelo preço do modelo de transcrição, e não pelo do Realtime
  // (referência dos eventos do servidor, conferida em 2026-11-27): em tokens ou em segundos.
  z.object({
    type: z.literal("conversation.item.input_audio_transcription.completed"),
    item_id: z.string().optional(),
    transcript: z.string(),
    usage: transcriptionEventUsage,
  }),
  z.object({ type: z.literal("conversation.item.input_audio_transcription.delta"), item_id: z.string().optional(), delta: z.string() }),
  z.object({ type: z.literal("input_audio_buffer.committed"), item_id: z.string() }),
  z.object({
    type: z.literal("response.function_call_arguments.done"),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string(),
  }),
  z.object({ type: z.literal("input_audio_buffer.speech_started") }),
  z.object({ type: z.literal("input_audio_buffer.speech_stopped") }),
  z.object({
    type: z.literal("response.done"),
    response: z.object({
      usage: responseDoneUsage,
      // Os itens que a resposta produziu: com `function_call`, a resposta pede ferramenta e o turno
      // de um teste do agente não acabou.
      output: z.array(z.object({ type: z.string() })).nullish(),
    }),
  }),
  z.object({ type: z.literal("error"), error: z.object({ message: z.string() }) }),
]);

const modelResource = z.object({ id: z.string(), object: z.literal("model") });
// 429 nem sempre é "espere": estes códigos (e o tipo `insufficient_quota`) dizem que falta crédito ou
// que um teto de gasto foi atingido, e repetir não resolve.
const BILLING_CODES = new Set([
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "insufficient_quota",
]);
const providerError = z.object({ error: z.object({ code: z.string().nullish(), type: z.string().nullish() }) });
const isBillingError = (body: unknown): boolean => {
  const error = providerError.safeParse(body).data?.error;
  return BILLING_CODES.has(error?.code ?? "") || BILLING_CODES.has(error?.type ?? "");
};
const isRegionError = (body: unknown): boolean => providerError.safeParse(body).data?.error.code === "unsupported_country_region_territory";
const chatUsage = z.object({
  usage: z.object({
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().optional() }).nullish(),
  }),
});
/** O consumo de `/chat/completions`: a entrada em cache sai do total de entrada, para não ser cobrada duas vezes. */
const chatUsageOf = (body: unknown): Usage => {
  const usage = chatUsage.safeParse(body).data?.usage;
  if (!usage) return {};
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return { inputTokens: usage.prompt_tokens - cached, cachedInputTokens: cached, outputTokens: usage.completion_tokens };
};

const classifyError = (status: number, body: unknown): KeyCheckResult | undefined => {
  if (status === 429 && isBillingError(body)) return "no_credit";
  if (status === 403 && isRegionError(body)) return "region_unavailable";
  return undefined;
};

function parseArguments(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    // Devolve o texto cru: a validação da ferramenta recusa e o modelo recebe o erro para corrigir.
    return json;
  }
}

type RealtimeUsage = NonNullable<z.infer<typeof responseDoneUsage>>;

/**
 * O uso de uma resposta, separado como a OpenAI cobra. Sem o detalhe (formato antigo), tudo vai no
 * preço cheio de áudio: superestima, nunca subestima.
 */
export function usageOf(usage: RealtimeUsage): Usage {
  const input = usage.input_token_details;
  const output = usage.output_token_details;
  if (!input || !output) return { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0 };
  const cachedText = input.cached_tokens_details?.text_tokens ?? 0;
  const cachedAudio = input.cached_tokens_details?.audio_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (input.audio_tokens ?? 0) - cachedAudio),
    textInputTokens: Math.max(0, (input.text_tokens ?? 0) - cachedText),
    cachedInputTokens: input.cached_tokens ?? cachedText + cachedAudio,
    outputTokens: output.audio_tokens ?? 0,
    textOutputTokens: output.text_tokens ?? 0,
  };
}

const transcription: RecordingTranscriber = {
  model: TRANSCRIBE_MODEL,
  pricing: TRANSCRIBE_PRICING,
  maxAudioBytes: TRANSCRIBE_MAX_BYTES,
  transcribe(apiKey, input, options = {}) {
    // Cópia com buffer próprio: o `Blob` não aceita a vista genérica de `Uint8Array`.
    const audio = new Uint8Array(input.audio.byteLength);
    audio.set(input.audio);
    const form = new FormData();
    form.set("model", TRANSCRIBE_MODEL);
    form.set("language", input.language.split("-")[0] ?? input.language);
    form.set("response_format", "json");
    form.set("file", new Blob([audio], { type: "audio/wav" }), "gravacao.wav");
    return transcribeOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/audio/transcriptions`,
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        model: TRANSCRIBE_MODEL,
        pricing: TRANSCRIBE_PRICING,
        read: (body) => transcriptionBody.safeParse(body).data?.text.trim() ?? null,
        usage: (body) => {
          const usage = transcriptionUsage.safeParse(body).data?.usage;
          return usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : { seconds: input.seconds };
        },
        classify: classifyError,
      },
      options,
    );
  },
};

const engine: VoiceEngine = {
  id: "openai-realtime",
  label: "OpenAI Realtime",
  provider: "openai",
  // A OpenAI documenta data residency por projeto/região (Estados Unidos, Europa, Reino Unido,
  // Japão, entre outros) — não um país fixo por provedor. Como a instalação usa a API padrão, sem
  // projeto regional escolhido pelo operador, o lugar de processamento depende da conta dele.
  // Fonte: developers.openai.com/api/docs/guides/your-data (consultado em 12/11/2026).
  processingLocation: { kind: "undeclared" },
  // O marco de fim da vez que `callerTurnEnded` emite (veja acima).
  callerTurnSource: "vad",
  voices: VOICES,
  defaultVoice: DEFAULT_VOICE,
  // O teste do agente (fatia 7b, seção 5.3 de docs/specs/2026-11-21-testes-do-agente.md): a mesma
  // sessão, com texto de entrada (`conversation.item.create` com `input_text`) e saída só em texto
  // (`output_modalities: ["text"]`), cobrada no preço de texto.
  textMode: true,
  pricing: {
    // gpt-realtime-2.1, por milhão de tokens: áudio US$ 32 (entrada) e US$ 64 (saída); texto US$ 4
    // e US$ 24; entrada em cache US$ 0,40. Cada resposta reconta a conversa inteira como entrada, e
    // quase toda ela vem do cache: cobrar tudo como áudio novo dava seis vezes o valor da fatura.
    centsPerMillionInputTokens: 3200,
    centsPerMillionOutputTokens: 6400,
    centsPerMillionTextInputTokens: 400,
    centsPerMillionCachedInputTokens: 40,
    centsPerMillionTextOutputTokens: 2400,
    checkedOn: "2026-11-12",
    source: "https://developers.openai.com/api/docs/pricing",
  },

  async connect(config, apiKey, options = {}) {
    const emitter = new SessionEmitter();
    const textMode = config.mode === "text";
    let configured = false;
    let responseActive = false;
    const queuedResponses: object[] = [];
    // Orientações à espera do fim da resposta em curso, na ordem em que chegaram.
    const queuedGuidance: string[] = [];
    let closed = false;
    // Falas de quem ligou já fechadas num item e ainda sem resposta, e as que já tiveram resposta. A
    // transcrição corre em paralelo à resposta (referência, `input_audio_transcription`), então um
    // pedaço dela pode chegar depois: texto de item já respondido não é quem ligou falando agora.
    const unansweredItems = new Set<string>();
    const answeredItems = new Set<string>();
    // O servidor já viu o fim da fala: item fechado à espera da resposta, ou resposta em curso.
    const answering = (): boolean => responseActive || unansweredItems.size > 0;
    // A fala do agente por item, na ordem: em que ms do áudio emitido nesta sessão o item começou e
    // quanto dele foi emitido. É o que permite cortar no histórico o que a ponte não chegou a tocar.
    const spokenItems: { itemId: string; startMs: number; emittedMs: number }[] = [];
    let emittedMs = 0;
    // O áudio de quem ligou mandado ao provedor, e quanto dele cada item fechado leva: sem `usage` na
    // transcrição, o consumo é estimado por isto. O item leva tudo desde o item anterior, silêncio
    // inclusive, e a estimativa pende para mais.
    let sentMs = 0;
    let committedMs = 0;
    const committedItems = new Map<string, number>();

    let sessionReady: () => void = () => undefined;
    let sessionFailed: (error: Error) => void = () => undefined;
    const ready = new Promise<void>((resolve, reject) => {
      sessionReady = resolve;
      sessionFailed = reject;
    });

    // A API recusa um `response.create` enquanto outra resposta está em curso; o pedido espera a vez.
    /**
     * O consumo da transcrição de um item, que o provedor cobra à parte (item 3.4 da revisão fria da
     * 0.50.0). Sem `usage`, a conta sai dos segundos de áudio que o item levou, no preço por minuto, e
     * a linha vai marcada como estimada. Sem o item (evento fora da forma), o áudio ainda sem
     * transcrição conta inteiro.
     */
    const transcriptionLine = (usage: z.infer<typeof transcriptionEventUsage>, itemId: string | undefined): SideUsageLine => {
      const known = itemId === undefined ? undefined : committedItems.get(itemId);
      let ms = known ?? 0;
      if (known !== undefined && itemId !== undefined) committedItems.delete(itemId);
      else {
        for (const each of committedItems.values()) ms += each;
        ms += sentMs - committedMs;
        committedItems.clear();
        committedMs = sentMs;
      }
      const line = { model: TRANSCRIBE_MODEL, pricing: TRANSCRIBE_PRICING };
      if (usage?.type === "tokens") return { ...line, usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens }, estimated: false };
      if (usage?.type === "duration") return { ...line, usage: { seconds: usage.seconds }, estimated: false };
      return { ...line, usage: { seconds: ms / 1000 }, estimated: true };
    };

    const requestResponse = (response: object): void => {
      if (responseActive) {
        queuedResponses.push(response);
        return;
      }
      responseActive = true;
      socket.send({ type: "response.create", response });
    };

    // O item de sistema não pede resposta: é contexto para a próxima, que segue o fluxo normal.
    const sendGuidance = (): void => {
      if (closed) {
        queuedGuidance.length = 0;
        return;
      }
      for (let text = queuedGuidance.shift(); text !== undefined; text = queuedGuidance.shift()) {
        socket.send({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text }] } });
      }
    };

    const onMessage = (raw: unknown): void => {
      const parsed = serverEvent.safeParse(raw);
      if (!parsed.success) return;
      const event = parsed.data;
      switch (event.type) {
        case "session.updated":
          configured = true;
          sessionReady();
          break;
        case "response.created":
          responseActive = true;
          for (const id of unansweredItems) answeredItems.add(id);
          unansweredItems.clear();
          break;
        case "input_audio_buffer.committed":
          unansweredItems.add(event.item_id);
          committedItems.set(event.item_id, sentMs - committedMs);
          committedMs = sentMs;
          break;
        case "response.output_audio.delta": {
          const ulaw = Buffer.from(event.delta, "base64");
          const ms = ulaw.length / PCMU_BYTES_PER_MS;
          if (event.item_id !== undefined) {
            const last = spokenItems.at(-1);
            if (last?.itemId === event.item_id) last.emittedMs += ms;
            else spokenItems.push({ itemId: event.item_id, startMs: emittedMs, emittedMs: ms });
          }
          emittedMs += ms;
          emitter.emit("audio", ulawToPcm16(ulaw));
          break;
        }
        case "response.output_audio_transcript.done":
          if (event.transcript) emitter.emit("transcript", { speaker: "agent", text: event.transcript });
          break;
        case "response.output_text.done":
          if (event.text) emitter.emit("transcript", { speaker: "agent", text: event.text });
          break;
        case "conversation.item.input_audio_transcription.completed":
          // O eco do `prompt` (o vocabulário do agente) não é fala de quem ligou: sai sem o texto, e o
          // custo da transcrição continua no extrato.
          if (echoesTranscriptionPrompt(event.transcript, config.vocabulary)) {
            emitter.emit("transcriptDiscarded", { reason: "echoed_vocabulary", words: transcriptWords(event.transcript).length });
          } else if (event.transcript.trim()) emitter.emit("transcript", { speaker: "user", text: event.transcript.trim() });
          emitter.emit("sideUsage", transcriptionLine(event.usage, event.item_id));
          break;
        case "conversation.item.input_audio_transcription.delta":
          if (event.delta.trim() && !(event.item_id && answeredItems.has(event.item_id))) emitter.emit("callerActivity", { words: true });
          break;
        case "response.function_call_arguments.done":
          emitter.emit("toolCall", { id: event.call_id, name: event.name, args: parseArguments(event.arguments) });
          break;
        case "input_audio_buffer.speech_started":
          // Emitido mesmo sem resposta em curso: o modelo gera mais rápido que o tempo real, então a
          // ponte pode ainda estar tocando uma fala que, para a API, já terminou. Quem toca responde
          // com `played`, e o corte no histórico sai de lá.
          emitter.emit("interrupted");
          emitter.emit("callerActivity", { words: false });
          break;
        case "input_audio_buffer.speech_stopped":
          // O fim da fala que a detecção do provedor viu: é o marco da latência por turno.
          emitter.emit("callerTurnEnded", { source: "vad" });
          break;
        case "response.done": {
          responseActive = false;
          const usage = event.response.usage;
          if (usage) emitter.emit("usage", usageOf(usage));
          // A orientação entra antes da próxima resposta da fila: ela é contexto para essa resposta.
          sendGuidance();
          const next = queuedResponses.shift();
          if (next) requestResponse(next);
          // Em texto, o fim do turno: a resposta acabou sem pedir ferramenta, e nenhuma outra espera
          // a vez (duas ferramentas na mesma resposta pedem duas respostas, e o turno é das duas).
          else if (textMode && !(event.response.output ?? []).some((item) => item.type === "function_call")) emitter.emit("turnDone");
          break;
        }
        case "error": {
          const error = new Error(`OpenAI Realtime: ${event.error.message}`);
          // Sem isto, um `response.create` recusado deixaria a fila de falas presa para sempre.
          responseActive = false;
          // Sem resposta em curso, a orientação que esperava sai, para não passar à frente a próxima.
          sendGuidance();
          if (configured) emitter.emit("error", error);
          else sessionFailed(error);
          break;
        }
      }
    };

    const socket = await openProviderSocket({
      url: `${options.baseUrl ?? DEFAULT_BASE_URL}?model=${encodeURIComponent(options.model ?? DEFAULT_MODEL)}`,
      headers: { Authorization: `Bearer ${apiKey}` },
      label: "OpenAI Realtime",
      emitter,
      onMessage,
      onClosed: (detail) => sessionFailed(new Error(`OpenAI Realtime: the connection closed before the session was confirmed (${detail})`)),
      timeout: options,
    });

    // O idioma só existe como parâmetro na transcrição; a fala segue a instrução.
    const instructions = `${instructionsWithVocabulary(config.instructions, config.vocabulary)}\n\nSpeak only in ${config.language}.`;
    const tools = config.tools.map((tool) => ({ type: "function", ...tool }));
    const prompt = transcriptionPromptOf(config.vocabulary);
    socket.send({
      type: "session.update",
      // Em texto, nada de áudio: sem formato, voz, transcrição nem detecção de fala. As instruções e
      // as ferramentas são as mesmas da ligação.
      session: textMode
        ? { type: "realtime", instructions, output_modalities: ["text"], tools }
        : {
            type: "realtime",
            instructions,
            output_modalities: ["audio"],
            audio: {
              input: {
                format: AUDIO_FORMAT,
                // Sem termos, o `prompt` nem aparece: a sessão fica igual à de antes.
                transcription: {
                  model: TRANSCRIBE_MODEL,
                  language: config.language.split("-")[0],
                  ...(prompt !== undefined && { prompt }),
                },
                // Ambiente `normal` ou ausente: a sessão fica igual à de antes.
                ...(config.listeningEnvironment === "noisy"
                  ? NOISY_INPUT
                  : { turn_detection: { type: "server_vad", create_response: true, interrupt_response: true } }),
              },
              output: { format: AUDIO_FORMAT, voice: config.voiceId ?? DEFAULT_VOICE },
            },
            tools,
          },
    });
    await awaitSessionReady(ready, socket, { label: "OpenAI Realtime", emitter, timeout: options });

    const session: VoiceSession = {
      on: (event, handler) => emitter.on(event, handler),
      sendAudio(pcm16_8k) {
        sentMs += pcm16_8k.length / PCM16_BYTES_PER_MS;
        socket.send({ type: "input_audio_buffer.append", audio: pcm16ToUlaw(pcm16_8k).toString("base64") });
      },
      sendToolResult(id, result) {
        socket.send({
          type: "conversation.item.create",
          item: { type: "function_call_output", call_id: id, output: JSON.stringify(result ?? null) },
        });
        requestResponse({});
      },
      sendUserText(text) {
        if (closed) return;
        socket.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
        requestResponse({});
      },
      say(text) {
        requestResponse({
          instructions: `Say exactly the following to the caller, in ${config.language}, without adding anything: "${text}"`,
        });
      },
      closeCallerTurn() {
        // Se o servidor já viu o fim da fala (item fechado à espera da resposta, ou resposta em
        // curso), ele só está lento: o `commit` de buffer vazio dá `error`, que soltaria a fila de
        // falas por cima da resposta, e o `response.create` enfileirado faria o agente falar duas vezes.
        // Não agiu (`false`): a resposta que vier não foi forçada, e conta na latência por turno.
        if (answering()) return false;
        // Fecha o que quem ligou disse num item e pede a resposta: o servidor não viu o fim da fala.
        socket.send({ type: "input_audio_buffer.commit" });
        requestResponse({});
        return true;
      },
      answering,
      played(ms) {
        if (closed) return;
        // O primeiro item que não tocou inteiro é onde a fala foi cortada; o que veio antes já tocou.
        const cut = spokenItems.find((item) => ms < item.startMs + item.emittedMs);
        if (!cut) return;
        const audioEndMs = Math.floor(Math.min(Math.max(ms - cut.startMs, 0), cut.emittedMs));
        socket.send({ type: "conversation.item.truncate", item_id: cut.itemId, content_index: 0, audio_end_ms: audioEndMs });
        // O resto foi descartado pela ponte: o emitido passa a ser o tocado, e os itens já contados saem.
        emittedMs = ms;
        spokenItems.length = 0;
      },
      guide(text) {
        if (closed) return;
        queuedGuidance.push(text);
        if (!responseActive) sendGuidance();
      },
      close() {
        closed = true;
        queuedGuidance.length = 0;
        return socket.close();
      },
    };
    emitter.on("closed", () => {
      closed = true;
      queuedGuidance.length = 0;
    });

    if (config.greeting) session.say(config.greeting);
    return session;
  },

  analyzes: true,

  classifyTarget: true,

  classifyPricing: (model) => OUTCOME_PRICING_BY_MODEL.get(model),

  async classifyOutcome(apiKey, input, options: ClassifyOptions = {}) {
    const analyze = input.analyze === true;
    // O modelo configurado pelo dono é o do pedido, do corpo e do preço; sem ele, o de sempre. Sem
    // endpoint, quem cobra é o próprio provedor deste motor: modelo fora da tabela de preço sairia
    // cobrado e contado como "não medido", então ele cai no modelo de tabela (o custo volta a ser
    // medido). Com endpoint, quem cobra é o outro provedor, e o modelo é o que o dono pediu.
    const asked = options.model ?? OUTCOME_MODEL;
    const model = options.baseUrl === undefined && !OUTCOME_PRICING_BY_MODEL.has(asked) ? OUTCOME_MODEL : asked;
    const pricing =
      options.baseUrl !== undefined
        ? options.model === undefined
          ? OUTCOME_PRICING
          : OUTCOME_PRICING_UNKNOWN
        : (OUTCOME_PRICING_BY_MODEL.get(model) ?? OUTCOME_PRICING);
    return classifyOutcomeOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/chat/completions`,
        headers: { Authorization: `Bearer ${apiKey}` },
        model,
        pricing,
        // Sem `analyze`, o pedido é exatamente o só de desfecho: quem usa só o desfecho não paga a análise.
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: analyze ? analysisPrompt(input) : outcomePrompt(input) }],
          response_format: analyze
            ? { type: "json_schema", json_schema: { name: "analise", strict: true, schema: ANALYSIS_SCHEMA } }
            : { type: "json_schema", json_schema: { name: "desfecho", strict: true, schema: OUTCOME_GUESS_SCHEMA } },
        }),
        read: (body) => readClassifyText((body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content, analyze),
        usage: chatUsageOf,
        classify: classifyError,
      },
      classifyOptionsFor(options, analyze),
    );
  },

  transcription,

  checkKey(apiKey, options = {}) {
    const model = options.model ?? DEFAULT_MODEL;
    return checkKeyOverHttp(
      {
        url: `${options.baseUrl ?? DEFAULT_API_URL}/models/${encodeURIComponent(model)}`,
        headers: { Authorization: `Bearer ${apiKey}` },
        model,
        accepted: modelResource,
        classify: classifyError,
      },
      options,
    );
  },
};

export default engine;
