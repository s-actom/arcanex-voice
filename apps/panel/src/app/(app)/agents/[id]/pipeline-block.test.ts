// Server-render the agent page's "Pipeline" section (slice 5b-1). In all three languages, check missing
// transcription, conversational brains with priced models, ElevenLabs voices with labels and Listen, missing
// keys, voices without samples, and the 9.1 notice with and without confirmation. Download nothing before a
// click. This section does not save independently.
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import en from "../../../../i18n/en/agents";
import enVoice from "../../../../i18n/en/voice";
import es from "../../../../i18n/es/agents";
import esVoice from "../../../../i18n/es/voice";
import type { Locale } from "../../../../i18n/locales";
import ptBR from "../../../../i18n/pt-BR/agents";
import type { AgentsDictionary } from "../../../../i18n/en/agents";
import ptBRVoice from "../../../../i18n/pt-BR/voice";
import type { VoiceDictionary } from "../../../../i18n/en/voice";
import { formatDateTime } from "../../../../ui/format";
import type { Engine } from "../../../../ui/types";
import { DRAFT_TAB, changedTabs, type AgentTab } from "./agent-tabs";
import { choiceOnlyOnScreen, conversationalBrains, draftAfterSave, PipelinePanel, VoiceRows, type PipelineBrainOption, type PipelinePanelProps, type PipelineSynthesizer, type PipelineTranscriber, type VoicesState } from "./pipeline-block";
import { NO_PIECES, pipelineToSave, type PipelinePieces } from "./pipeline-pieces";
import { playSample } from "./voice-field";

const PIPELINE: Engine = {
  id: "pipeline",
  label: "Pipeline (transcrição, cérebro e voz)",
  provider: "pipeline",
  processingLocation: { kind: "undeclared" },
  requiresKey: false,
  classifyTarget: false,
  baseUrl: null,
  classifyModel: null,
  classifyModelUnmeasured: false,
  classifyKeyConfigured: false,
  voices: [],
  defaultVoice: null,
  keyConfigured: false,
  keyCheck: null,
  priceCheckedOn: "2026-11-23",
  priceSource: "pipeline",
  assembled: true,
  unavailable: { reason: "no_live_transcriber" },
};
const CONFIRMED_AT = "2026-11-20T15:30:00.000Z";
const ELEVENLABS: PipelineSynthesizer = { id: "elevenlabs", label: "ElevenLabs", provider: "elevenlabs", processingLocation: { kind: "undeclared" }, configured: true, consent: { name: "Ana Souza", at: CONFIRMED_AT } };
const VOICES: VoicesState = {
  state: "ready",
  failure: null,
  voices: [
    { id: "v-bia", name: "Bia", languages: ["pt-BR"], previewUrl: "https://storage.example.invalid/bia.mp3" },
    { id: "v-ze", name: "Zé", languages: [] },
  ],
};
const PRICE = { centsPerMillionInputTokens: 5, centsPerMillionOutputTokens: 40, source: "https://exemplo.invalid/precos", checkedOn: "2026-03-01" };
const BRAINS: PipelineBrainOption[] = [
  { id: "openai", label: "OpenAI", chat: true, configured: true, keyCheck: { result: "accepted" } },
  { id: "mudo", label: "Cérebro que não conversa", chat: false, configured: true, keyCheck: { result: "accepted" } },
  { id: "anthropic", label: "Anthropic", chat: true, configured: true, keyCheck: { result: "rejected" } },
  { id: "deepseek", label: "DeepSeek", chat: true, configured: false, keyCheck: null },
];
const MODELS = { fetchedAt: "2026-03-01T15:00:00.000Z", stale: false, models: [{ id: "com-preco", label: "Com preço", price: PRICE }, { id: "sem-preco", label: "Sem preço" }] };

const DICTS: Array<[Locale, AgentsDictionary, VoiceDictionary]> = [
  ["pt-BR", ptBR, ptBRVoice],
  ["en", en, enVoice],
  ["es", es, esVoice],
];

const render = (over: Partial<PipelinePanelProps> = {}, [locale, t, voiceT]: [Locale, AgentsDictionary, VoiceDictionary] = DICTS[0] as [Locale, AgentsDictionary, VoiceDictionary]): string =>
  renderToStaticMarkup(
    createElement(PipelinePanel, {
      t,
      voiceT,
      locale,
      pipeline: PIPELINE,
      canConfigure: true,
      synthesizers: [ELEVENLABS],
      brains: BRAINS,
      pieces: NO_PIECES,
      onPieces: () => undefined,
      brainModels: MODELS,
      voicesOf: { elevenlabs: VOICES },
      ...over,
    }),
  );
const escaped = (text: string): string => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
const fill = (text: string, values: Record<string, string>): string => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

describe("PipelinePanel", () => {
  it.each(DICTS)("In %s, shows missing transcription, labeled voices from ElevenLabs with a Listen button, and the confirmed 9.1 notice", (locale, t, voiceT) => {
    const html = render({}, [locale, t, voiceT]);
    expect(html).toContain('id="pipeline"');
    expect(html).toContain(escaped(t.pipelineTranscriberNone));
    // Without a real transcription option, hide its confirmation.
    expect(html).not.toContain(escaped(fill(t.pipelineTranscriberNotice, { provider: "OpenAI" })));
    expect(html).toContain(escaped(t.pipelineVoicesNote));
    // Every voice has a provider label. Voices with samples have Listen and those without say "sem amostra".
    expect(html.match(/>ElevenLabs</g)?.length).toBeGreaterThanOrEqual(3);
    expect(html).toContain(`aria-label="${escaped(fill(t.pipelineVoiceListen, { voice: "Bia" }))}"`);
    expect(html).toContain('<audio preload="none" src="https://storage.example.invalid/bia.mp3">');
    expect(html).toContain(escaped(t.pipelineVoiceNoSample));
    expect(html).not.toContain(fill(t.pipelineVoiceListen, { voice: "Zé" }));
    // Show the 9.1 notice next to the voice, describing what is sent and who confirmed it and when.
    expect(html).toContain(escaped(fill(voiceT.confirm, { provider: "ElevenLabs" })));
    expect(html).toContain(escaped(fill(t.pipelineConfirmedBy, { who: "Ana Souza", when: formatDateTime(CONFIRMED_AT, locale) })));
  });

  it("When no voice has a sample, renders no audio elements and states that for each voice", () => {
    const html = render({ voicesOf: { elevenlabs: { state: "ready", failure: null, voices: [{ id: "a", name: "A", languages: [] }, { id: "b", name: "B", languages: [] }] } } });
    expect(html).not.toContain("<audio");
    expect(html.split(ptBR.pipelineVoiceNoSample).length - 1).toBe(2);
  });

  it.each(DICTS)("In %s, reports that no key is saved, links to Settings → Voice, and omits the list", (locale, t, voiceT) => {
    const html = render({ synthesizers: [{ ...ELEVENLABS, configured: false, consent: null }], voicesOf: {} }, [locale, t, voiceT]);
    expect(html).toContain(escaped(fill(t.pipelineVoiceNoKey, { provider: "ElevenLabs" })));
    expect(html).toContain('href="/settings/voice"');
    expect(html).toContain(escaped(t.pipelineVoiceLink));
    expect(html).not.toContain("<audio");
    expect(html).not.toContain("<ul");
    // The unconfirmed notice stays visible with or without a key.
    expect(html).toContain(escaped(t.pipelineUnconfirmed));
  });

  it.each(DICTS)("In %s, shows the unconfirmed 9.1 notice and identifies the person who left the team", (locale, t, voiceT) => {
    const unconfirmed = render({ synthesizers: [{ ...ELEVENLABS, consent: null }] }, [locale, t, voiceT]);
    // Show the voice notice once. Without real transcription, there is no corresponding notice.
    const times = (html: string): number => html.split(escaped(t.pipelineUnconfirmed)).length - 1;
    expect(times(unconfirmed)).toBe(1);
    expect(times(render({}, [locale, t, voiceT]))).toBe(0);
    expect(unconfirmed).not.toContain("{who}");
    expect(unconfirmed).not.toContain(escaped(fill(t.pipelineConfirmedBy, { who: "Ana Souza", when: formatDateTime(CONFIRMED_AT, locale) })));
    const gone = render({ synthesizers: [{ ...ELEVENLABS, consent: { name: null, at: CONFIRMED_AT } }] }, [locale, t, voiceT]);
    expect(gone).toContain(escaped(fill(t.pipelineConfirmedBy, { who: t.pipelineRemovedPerson, when: formatDateTime(CONFIRMED_AT, locale) })));
  });

  it("A voice that runs on this server needs no notice because text stays here", () => {
    const html = render({ synthesizers: [{ ...ELEVENLABS, processingLocation: { kind: "this-server" }, consent: null }] });
    expect(html).not.toContain(escaped(fill(ptBRVoice.confirm, { provider: "ElevenLabs" })));
    expect(html.match(/data-testid="pipeline-consent"/g)).toBeNull();
  });

  const OPENAI_EAR: PipelineTranscriber = { id: "openai", label: "OpenAI (gpt-4o-mini-transcribe)", provider: "openai", processingLocation: { kind: "undeclared" }, keyConfigured: true, consent: null };
  const LIVE: Engine = { ...PIPELINE, unavailable: null };

  it.each(DICTS)("In %s (slice 6), OpenAI transcription has a 9.1 notice and a confirmation button that does not submit the form", (locale, t, voiceT) => {
    const html = render({ pipeline: LIVE, transcribers: [OPENAI_EAR] }, [locale, t, voiceT]);
    expect(html).not.toContain(escaped(t.pipelineTranscriberNone));
    expect(html).toContain("OpenAI (gpt-4o-mini-transcribe)");
    expect(html).toContain(escaped(fill(t.pipelineTranscriberNotice, { provider: "OpenAI" })));
    expect(html).toContain(escaped(t.pipelineTranscriberUnconfirmed));
    expect(html).toContain(escaped(fill(t.pipelineTranscriberConfirm, { provider: "OpenAI" })));
    expect(html).not.toContain(escaped(t.pipelineTranscriberNoKey));
    expect(html).not.toContain('type="submit"');
  });

  it.each(DICTS)("In %s (slice 6), confirmed transcription shows who confirmed and when and offers removal. A missing key shows where to find it", (locale, t, voiceT) => {
    const confirmed = render({ pipeline: LIVE, transcribers: [{ ...OPENAI_EAR, consent: { name: "Ana Souza", at: CONFIRMED_AT } }] }, [locale, t, voiceT]);
    expect(confirmed).toContain(escaped(fill(t.pipelineConfirmedBy, { who: "Ana Souza", when: formatDateTime(CONFIRMED_AT, locale) })));
    expect(confirmed).toContain(escaped(t.pipelineTranscriberRemove));
    expect(confirmed).not.toContain(escaped(fill(t.pipelineTranscriberConfirm, { provider: "OpenAI" })));
    const noKey = render({ pipeline: { ...PIPELINE, unavailable: { reason: "no_transcriber_key" } }, transcribers: [{ ...OPENAI_EAR, keyConfigured: false }] }, [locale, t, voiceT]);
    expect(noKey).toContain(escaped(t.pipelineTranscriberNoKey));
  });

  it.each([
    ["pt-BR", ptBR, ptBRVoice, "Transcrição provisória: a definitiva vem com a medida da transcrição."],
    ["en", en, enVoice, "Provisional transcription: the final one comes with the transcription measurement."],
    ["es", es, esVoice, "Transcripción provisional: la definitiva llega con la medición de la transcripción."],
  ] as const)("In %s (slice 6b), describes transcription as provisional and leaves unconfirmed options out of the picker", (locale, t, voiceT, line) => {
    const confirmed = { ...OPENAI_EAR, consent: { name: "Ana Souza", at: CONFIRMED_AT } };
    const html = render({ pipeline: LIVE, transcribers: [confirmed], pieces: { ...NO_PIECES, transcriber: "openai" } }, [locale, t, voiceT]);
    expect(html).toContain(escaped(line));
    expect(html).toContain(`>${t.pipelineTranscriberChoice}<`);
    expect(html).toContain('<option value="openai" selected="">OpenAI (gpt-4o-mini-transcribe)</option>');
    // Without confirmation, keep the provisional description and hide the selection. Show only the confirm
    // button.
    const unconfirmed = render({ pipeline: LIVE, transcribers: [OPENAI_EAR] }, [locale, t, voiceT]);
    expect(unconfirmed).toContain(escaped(line));
    expect(unconfirmed).not.toContain(`>${t.pipelineTranscriberChoice}<`);
    // Without real transcription, omit the provisional description.
    expect(render({}, [locale, t, voiceT])).not.toContain(escaped(line));
  });

  it.each(DICTS)("In %s (slice 6b), each voice from the confirmed account has \"Usar\" and the selected voice is marked. The unconfirmed account has neither", (locale, t, voiceT) => {
    const html = render({ pieces: { ...NO_PIECES, synthesizer: "elevenlabs", voiceId: "v-ze" } }, [locale, t, voiceT]);
    expect(html).toContain(`aria-label="${escaped(fill(t.pipelineVoiceUse, { voice: "Bia" }))}"`);
    const radios = html.match(/<input type="radio"[^>]*>/g) ?? [];
    expect(radios).toEqual([
      `<input type="radio" aria-label="${escaped(fill(t.pipelineVoiceUse, { voice: "Bia" }))}" name="pipeline-voice"/>`,
      `<input type="radio" aria-label="${escaped(fill(t.pipelineVoiceUse, { voice: "Zé" }))}" name="pipeline-voice" checked=""/>`,
    ]);
    const unconfirmed = render({ synthesizers: [{ ...ELEVENLABS, consent: null }] }, [locale, t, voiceT]);
    expect(unconfirmed).not.toContain('type="radio"');
    expect(unconfirmed).toContain(`aria-label="${escaped(fill(t.pipelineVoiceListen, { voice: "Bia" }))}"`);
  });

  it("Waits for the transcription request to finish before reporting a missing component", () => {
    expect(render({ pipeline: LIVE, transcribers: undefined })).not.toContain(escaped(ptBR.pipelineTranscriberNone));
  });

  it("Shows the message when the list fails to load", () => {
    expect(render({ voicesOf: { elevenlabs: { state: "failed", text: "Muitas leituras." } } })).toContain("Muitas leituras.");
    expect(render({ voicesOf: { elevenlabs: { state: "ready", voices: [], failure: "Não foi possível ler as vozes: sem crédito." } } })).toContain("Não foi possível ler as vozes: sem crédito.");
    expect(render({ loadError: "Sem permissão." })).toContain("Sem permissão.");
  });

  it("Offers brains that accept the key and models with prices, under the `pricePipeline` rule", () => {
    expect(conversationalBrains(BRAINS).map((brain) => brain.id)).toEqual(["openai"]);
    const html = render();
    expect(html).toContain('<option value="openai" selected="">OpenAI</option>');
    expect(html).not.toContain('value="mudo"');
    expect(html).not.toContain('value="anthropic"');
    expect(html).not.toContain('value="deepseek"');
    expect(html).toContain('<option value="com-preco" selected="">com-preco</option>');
    expect(html).not.toContain('value="sem-preco"');
    expect(render({ brainModels: { models: [{ id: "sem-preco", label: "Sem preço" }] } })).toContain(ptBR.pipelineModelNone);
    const none = render({ brains: [] });
    expect(none).toContain(escaped(ptBR.pipelineBrainNone));
    expect(none).toContain('href="/settings/brains"');
  });

  it.each(DICTS)("In %s, keeps a saved component that left the list selected and avoids showing another as the agent's choice", (locale, t, voiceT) => {
    const brainGone = render({ pieces: { ...NO_PIECES, brain: "anthropic", model: "modelo-velho" } }, [locale, t, voiceT]);
    expect(brainGone).toContain(`<option value="anthropic" disabled="" selected="">${escaped(fill(t.pipelineStoredGone, { piece: "anthropic" }))}</option>`);
    expect(brainGone).toContain('<option value="openai">OpenAI</option>');
    expect(brainGone).not.toContain('value="openai" selected');
    expect(brainGone).not.toContain('value="com-preco"');
    expect(brainGone).toContain(escaped(t.pipelineStoredGoneHint));
    const modelGone = render({ pieces: { ...NO_PIECES, brain: "openai", model: "sem-preco" } }, [locale, t, voiceT]);
    expect(modelGone).toContain('<option value="sem-preco" disabled="" selected="">');
    expect(modelGone).not.toContain('value="com-preco" selected');
    expect(modelGone).toContain(escaped(t.pipelineStoredGoneHint));
    const earGone = render({ pipeline: { ...PIPELINE, unavailable: null }, transcribers: [{ id: "openai", label: "OpenAI", provider: "openai", processingLocation: { kind: "undeclared" }, keyConfigured: true, consent: { name: "Ana", at: CONFIRMED_AT } }], pieces: { ...NO_PIECES, transcriber: "velha" } }, [locale, t, voiceT]);
    expect(earGone).toContain(`<option value="velha" disabled="" selected="">${escaped(fill(t.pipelineStoredGone, { piece: "velha" }))}</option><option value="openai">OpenAI</option></select>`);
    // Without a saved component, do not mark a selection as absent from the list.
    expect(render({}, [locale, t, voiceT])).not.toContain(escaped(t.pipelineStoredGoneHint));
  });

  it("Read-only users see one line without lists or audio", () => {
    const html = render({ canConfigure: false });
    expect(html).toContain(escaped(ptBR.pipelineReadOnly));
    expect(html).not.toContain("<audio");
    expect(html).not.toContain("<select");
  });

  it("Has no submit button, offers only the Listen button, and names only the voice picker field", () => {
    const html = render();
    expect([...html.matchAll(/\sname="([^"]*)"/g)].map((match) => match[1])).toEqual(["pipeline-voice", "pipeline-voice"]);
    expect(html).not.toContain('type="submit"');
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain('type="button"');
    expect(buttons[0]).toContain(escaped(fill(ptBR.pipelineVoiceListen, { voice: "Bia" })));
  });

  it("The page plays or downloads audio only after a click. Every audio element has `preload=\"none\"` and omits `autoplay`", () => {
    const html = render();
    const audios = html.match(/<audio[^>]*>/g) ?? [];
    expect(audios.length).toBeGreaterThan(0);
    for (const audio of audios) {
      expect(audio).toContain('preload="none"');
      // React writes `autoPlay=""`. Match without case sensitivity to cover both spellings.
      expect(audio).not.toMatch(/autoplay/i);
    }
  });
});

describe("playSample: Listen reports playback failures", () => {
  it("A rejected `play()` shows an error and restarts from the beginning", async () => {
    const element = { currentTime: 12, play: vi.fn(() => Promise.reject(new DOMException("blocked", "NotAllowedError"))) };
    const failed = vi.fn();
    await playSample(element, failed);
    expect(element.play).toHaveBeenCalledTimes(1);
    expect(element.currentTime).toBe(0);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("A successful `play()` shows no error, and a missing element shows one", async () => {
    const failed = vi.fn();
    await playSample({ currentTime: 0, play: () => Promise.resolve() }, failed);
    expect(failed).not.toHaveBeenCalled();
    await playSample(null, failed);
    expect(failed).toHaveBeenCalledTimes(1);
  });
});

// DESA-589: saving with a non-Pipeline engine does not submit a ElevenLabs voice selected in the section.
describe("Block voice selection with a non-Pipeline engine (DESA-589)", () => {
  const BIA: PipelinePieces = { transcriber: "openai", brain: "openai", model: "com-preco", synthesizer: "elevenlabs", voiceId: "v-bia" };
  const REALTIME = "OpenAI Realtime";
  const off = (over: Partial<NonNullable<PipelinePanelProps["engineField"]>> = {}): NonNullable<PipelinePanelProps["engineField"]> => ({
    pipelineOn: false,
    engineLabel: REALTIME,
    saved: null,
    onUsePipeline: () => undefined,
    ...over,
  });
  const noticeOf = (t: AgentsDictionary, voice = "Bia"): string => escaped(fill(t.pipelineVoiceOffPipeline, { voice, provider: "ElevenLabs", engine: REALTIME }));

  it.each(DICTS)("T1 in %s: a realtime engine with a voice selected shows both names and the Pipeline button", (locale, t, voiceT) => {
    const html = render({ pieces: BIA, engineField: off() }, [locale, t, voiceT]);
    expect(html).toContain(noticeOf(t));
    expect(html).toContain("OpenAI Realtime");
    expect(html).toContain(escaped(t.pipelineVoiceUsePipeline));
    // Junto da voz marcada, e só dela.
    expect(html.match(/data-testid="pipeline-voice-off"/g)?.length).toBe(1);
    const bia = html.indexOf(escaped(fill(t.pipelineVoiceUse, { voice: "Bia" })));
    const ze = html.indexOf(escaped(fill(t.pipelineVoiceUse, { voice: "Zé" })));
    const notice = html.indexOf('data-testid="pipeline-voice-off"');
    expect(bia).toBeLessThan(notice);
    expect(notice).toBeLessThan(ze);
  });

  it("T1: shows the warning before saving, including when a former Pipeline agent changes its choice", () => {
    const html = render({ pieces: { ...BIA, voiceId: "v-ze" }, engineField: off({ saved: BIA }) });
    expect(html).toContain(noticeOf(ptBR, "Zé"));
  });

  it("T2: shows no warning without block changes, with no voice selected, with the saved choice, with Pipeline selected, or with no engine field", () => {
    const none = (over: Partial<PipelinePanelProps>): void => expect(render(over)).not.toContain('data-testid="pipeline-voice-off"');
    none({ pieces: NO_PIECES, engineField: off() });
    // Only the brain changed for a non-Pipeline agent, so there is no voice warning.
    none({ pieces: { ...NO_PIECES, brain: "openai" }, engineField: off() });
    none({ pieces: BIA, engineField: off({ saved: BIA }) });
    none({ pieces: BIA, engineField: off({ pipelineOn: true }) });
    none({ pieces: BIA, engineField: off({ pipelineOn: true, saved: { ...BIA, voiceId: "v-ze" } }) });
    none({ pieces: BIA });
    expect(choiceOnlyOnScreen(false, NO_PIECES, null)).toBe(false);
    expect(choiceOnlyOnScreen(false, BIA, BIA)).toBe(false);
    expect(choiceOnlyOnScreen(true, BIA, null)).toBe(false);
    expect(choiceOnlyOnScreen(false, BIA, null)).toBe(true);
    expect(choiceOnlyOnScreen(false, { ...BIA, voiceId: "v-ze" }, BIA)).toBe(true);
  });

  it("If Pipeline is unavailable to the organization, keeps the warning and hides the button. The Engine field also prevents selecting it", () => {
    const html = render({ pieces: BIA, engineField: off({ onUsePipeline: undefined }) });
    expect(html).toContain(noticeOf(ptBR));
    expect(html).not.toContain(escaped(ptBR.pipelineVoiceUsePipeline));
  });

  /** Inspect the tree with the stateless notice expanded. Leave the stateful Listen control closed. */
  const elements = (node: ReactNode): ReactElement<Record<string, unknown>>[] => {
    if (Array.isArray(node)) return node.flatMap(elements);
    if (!isValidElement<Record<string, unknown>>(node)) return [];
    const own = typeof node.type === "function" && "offPipeline" in node.props ? elements((node.type as (props: unknown) => ReactNode)(node.props)) : [];
    return [node, ...own, ...elements(node.props.children as ReactNode)];
  };

  it("T3: the button calls only `onUsePipeline` and skips saving and calling API", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.reject(new Error("a API não pode ser chamada")));
    const onUsePipeline = vi.fn();
    const onChoose = vi.fn();
    const tree = VoiceRows({ t: ptBR, provider: "ElevenLabs", state: VOICES, choice: { chosen: "v-bia", onChoose, offPipeline: { engineLabel: REALTIME, onUsePipeline } } });
    const buttons = elements(tree).filter((element) => typeof element.props.onClick === "function");
    expect(buttons).toHaveLength(1);
    const button = buttons[0] as ReactElement<{ type: string; onClick(): void }>;
    // `type="button"` prevents submission from inside the agent form.
    expect(button.props.type).toBe("button");
    button.props.onClick();
    expect(onUsePipeline).toHaveBeenCalledTimes(1);
    expect(onChoose).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("T4: `pipelineToSave` remains unchanged. Saving a non-Pipeline agent omits `pipeline`", () => {
    const data = { transcribers: [], brains: BRAINS, synthesizers: [ELEVENLABS] };
    expect(pipelineToSave(false, BIA, null, data, MODELS)).toEqual({ unchanged: true });
    expect(pipelineToSave(false, BIA, BIA, data, MODELS)).toEqual({ choice: null });
  });

  // Minimal draft with `DRAFT_TAB` fields and pipeline components.
  type MiniDraft = { pipelineOn: boolean; pieces: PipelinePieces; voiceId: string };
  const TABS = DRAFT_TAB as unknown as Record<keyof MiniDraft, AgentTab>;

  it("T5: saving with a realtime engine keeps the draft components and marks the Agent tab as changed", () => {
    const before: MiniDraft = { pipelineOn: false, pieces: BIA, voiceId: "marin" };
    // Result returned after saving: null `pipeline` and other saved choices.
    const stored: MiniDraft = { pipelineOn: false, pieces: NO_PIECES, voiceId: "marin" };
    const after = draftAfterSave(stored, before, BIA, null);
    expect(after.pieces).toEqual(BIA);
    expect(after.voiceId).toBe("marin");
    expect(changedTabs(after, stored, TABS)).toEqual(["agente"]);
    // If the choice remains only in the panel, keep the warning after saving.
    expect(render({ pieces: after.pieces, engineField: off() })).toContain(noticeOf(ptBR));
  });

  it("T5: with no local choice, uses the saved draft and leaves the tab clean", () => {
    // Switching away from Pipeline without changing the section saves a null `pipeline`. Previous components
    // do not reappear.
    const leaving = draftAfterSave<MiniDraft>({ pipelineOn: false, pieces: NO_PIECES, voiceId: "" }, { pipelineOn: false, pieces: BIA, voiceId: "" }, BIA, BIA);
    expect(leaving.pieces).toEqual(NO_PIECES);
    // In Pipeline, use the saved value.
    const stored: MiniDraft = { pipelineOn: true, pieces: BIA, voiceId: "" };
    const inPipeline = draftAfterSave(stored, { pipelineOn: true, pieces: { ...BIA, model: "" }, voiceId: "" }, BIA, null);
    expect(inPipeline).toBe(stored);
    expect(changedTabs(inPipeline, stored, TABS)).toEqual([]);
  });
});
