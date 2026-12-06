import {
  type OrgQuery,
  CRM_CALL_NOTE_SETTING,
  DEFAULT_INBOUND_LIMIT,
  DEFAULT_VOICEMAIL_MAX_SECONDS,
  INBOUND_LIMIT_SETTING,
  DEFAULT_VOICEMAIL_LANGUAGE,
  VOICEMAIL_ENABLED_SETTING,
  VOICEMAIL_LANGUAGE_SETTING,
  VOICEMAIL_MAX_SECONDS_SETTING,
  encryptSecret,
  inboundLimitSchema,
  voicemailLanguageSchema,
  voicemailMaxSecondsSchema,
} from "@deskvoice/core";
import { z, type ZodType } from "zod";
import { DESKCOMM_CHANNEL_LABEL_MAX } from "@deskvoice/tools/deskcomm-channel";
import { WEBHOOK_EVENTS } from "@deskvoice/tools/webhook-events";
import { WEBHOOK_DEFAULT_TIMEOUT_SECONDS, WEBHOOK_MAX_TIMEOUT_SECONDS, WEBHOOK_MIN_TIMEOUT_SECONDS } from "@deskvoice/tools/webhook-timeout";
import type { VoiceEngine } from "@deskvoice/voice-engine";
import { ANALYSIS_SETTING, AUTO_TRANSCRIPTION_SETTING, OUTCOME_SETTING, TRANSCRIPTION_SETTING, classifyBaseUrlOf, classifyModelOf, engineClassifyTargetSetting, storedClassifyTargetOf } from "@deskvoice/voice-engine/types";
import { checkAnalysisBrain } from "./brains";
import { ApiError } from "./context";
import { engineKeySetting, listEngines } from "./pieces";

/**
 * A supported setting. `store` returns what goes into the database, including encrypted secrets. `view` maps
 * what API returns, with only `{ configured: true }` for a secret and never its value.
 */
interface SettingDefinition<T> {
  schema: ZodType<T>;
  secret: boolean;
  store(value: T, key: Buffer, previous: unknown): unknown;
  view(stored: unknown): unknown;
}

export interface Setting {
  secret: boolean;
  /** Effective default when the panel needs to show a value that was not saved. */
  fallback?: unknown;
  /** Validate the input (throw `ZodError`) and return the value to store. */
  store(input: unknown, key: Buffer, previous: unknown): unknown;
  view(stored: unknown): unknown;
  /** Reject attempts to replace or delete the saved value through this route by throwing `ApiError`. */
  guard?(previous: unknown): void;
  /** Saving an engine key tests it and invalidates the previous key's result. */
  engine?: VoiceEngine;
  /** Validate input against the stored value before `store`, throwing `ApiError` if rejected. */
  check?(input: unknown, q: OrgQuery): Promise<void>;
}

const setting = <T>(definition: SettingDefinition<T>): Setting => ({
  secret: definition.secret,
  store: (input, key, previous) => definition.store(definition.schema.parse(input), key, previous),
  view: definition.view,
});

const CONFIGURED = { configured: true };
const plain = <T>(schema: ZodType<T>): Setting => setting({ schema, secret: false, store: (value) => value, view: (stored) => stored });
const secretText = setting<string>({
  schema: z.string().trim().min(1).max(500),
  secret: true,
  store: (value, key) => encryptSecret(value, key),
  view: () => CONFIGURED,
});

/** Classification destination as shown in the panel, including only whether a key exists. */
export function classifyTargetView(stored: unknown): { baseUrl: string | null; model: string | null; apiKey: { configured: boolean } } {
  const target = storedClassifyTargetOf(stored);
  return { baseUrl: classifyBaseUrlOf(target.baseUrl) ?? null, model: classifyModelOf(target.model) ?? null, apiKey: { configured: target.apiKey !== undefined } };
}

const httpUrl = z.url({ protocol: /^https?$/ });
const storedConnector = z.object({ type: z.string(), url: z.string(), token: z.string() });
const storedHooks = z.array(z.object({ name: z.string(), url: z.string(), token: z.string().optional(), timeoutSeconds: z.number().optional(), events: z.array(z.string()).optional() }));

// Classification destination uses `https` and a public host because the routines process can reach the
// internal network. Save without a trailing slash because the provider path is appended. The model name
// comes from the provider. The routine applies the rule on read too. An endpoint saved outside the panel
// that fails validation receives no requests, and an invalid model falls back to the engine default.
const classifyBaseUrlSchema = z
  .string()
  .max(500)
  .transform((value) => value.trim())
  .refine((value) => classifyBaseUrlOf(value) !== undefined, "must be a public https URL with no credentials")
  .transform((value) => value.replace(/\/+$/, ""));
const classifyModelSchema = z
  .string()
  .max(200)
  .transform((value) => value.trim())
  .refine((value) => classifyModelOf(value) !== undefined, "model names take letters, digits and . _ : / -");

// Save the endpoint, model, and key together using the connector rule below. A key belongs to an address, so
// a blank key keeps the existing key only for the same endpoint. A new endpoint needs a new key. Never reuse
// the engine key for a custom endpoint. Without an endpoint, save only the model and classify at the
// official engine address using its key. In that case the engine bills the request, so require a model the
// engine can price (`classifyPricing`) to avoid unmeasured cost. With an endpoint, the owner chooses the
// model because the endpoint provider bills it. Use a function because each engine defines its model prices.
const classifyTargetOf = (engine: VoiceEngine): Setting =>
  setting<{ baseUrl?: string; model?: string; apiKey?: string }>({
    schema: z.object({ baseUrl: classifyBaseUrlSchema.optional(), model: classifyModelSchema.optional(), apiKey: z.string().trim().min(1).max(500).optional() }),
    secret: true,
    store(value, key, previous) {
      if (value.baseUrl === undefined) {
        if (value.apiKey !== undefined) throw new ApiError(400, "endpoint_required", "The classification key belongs to an endpoint: enter the endpoint too.");
        // Without an endpoint, the engine provider bills the request. A model the engine cannot price would
        // incur "não medido" cost. With an endpoint, use the endpoint provider's pricing and accept the
        // supplied model.
        if (value.model !== undefined && engine.classifyPricing?.(value.model) === undefined)
          throw new ApiError(
            400,
            "classify_model_unmeasured",
            "Without an endpoint the classification goes to the engine's own provider, which charges for it, and the project does not know this model's price: enter the endpoint, or leave the model empty to use the engine's priced model.",
          );
        return value.model === undefined ? {} : { model: value.model };
      }
      const kept = storedClassifyTargetOf(previous);
      const apiKey = value.apiKey ? encryptSecret(value.apiKey, key) : kept.baseUrl === value.baseUrl ? kept.apiKey : undefined;
      if (apiKey === undefined) throw new ApiError(400, "endpoint_key_required", "When the classification endpoint changes, enter its key again.");
      return { baseUrl: value.baseUrl, ...(value.model !== undefined && { model: value.model }), apiKey };
    },
    view: classifyTargetView,
  });

// A blank token on edit keeps the stored token because the panel never receives its value and must be able
// to express "não mexi". Keep it only for the MESMO destination. The token belongs to an address, and
// keeping it across a URL change would expose it to the new host. This route cannot write or delete type
// `waha` (a number connected through QR Code). Connect or disconnect it in Settings > WhatsApp. Replacing
// the connector here would leave a paired number unused and show "conectado" while delivery uses a different
// path.
// `deskcomm` may include the address of CRM (`crmUrl`), which enables the CRM contract (#330, slice 2), and
// an outgoing channel (`channelSessionId`, the name shown in `channelLabel`). A channel requires the CRM
// address. The token's destination includes type, `url`, and `crmUrl`. Changing only the channel keeps the
// token because CRM is the same. With `crmUrl`, stored `url` is the same address, which delivery does not
// read. Without `crmUrl`, nothing changes.
const isWaha = (stored: unknown): boolean => z.object({ type: z.literal("waha") }).safeParse(stored).success;
const crmUrlSchema = httpUrl.transform((value) => value.replace(/\/+$/, ""));
const connectorInput = z
  .object({
    type: z.enum(["deskcomm", "webhook"]),
    url: httpUrl,
    token: z.string().trim().min(1).max(500).optional(),
    crmUrl: crmUrlSchema.optional(),
    channelSessionId: z.uuid().optional(),
    channelLabel: z.string().trim().min(1).max(DESKCOMM_CHANNEL_LABEL_MAX).optional(),
  })
  .refine((value) => value.type === "deskcomm" || value.crmUrl === undefined, { message: "only the deskcomm connector takes a CRM address", path: ["crmUrl"] })
  .refine((value) => value.channelSessionId === undefined || value.crmUrl !== undefined, { message: "a CRM channel needs the CRM address", path: ["channelSessionId"] })
  .refine((value) => value.channelLabel === undefined || value.channelSessionId !== undefined, { message: "a channel name needs the channel", path: ["channelLabel"] });
type ConnectorInput = z.infer<typeof connectorInput>;
const storedConnectorView = z.object({ type: z.string(), url: z.string(), crmUrl: z.string().optional(), channelSessionId: z.string().optional(), channelLabel: z.string().optional() });
const connector: Setting = {
  guard(previous) {
    if (isWaha(previous)) throw new ApiError(409, "whatsapp_connected", "A WhatsApp number is connected by QR code: disconnect it before saving another connector.");
  },
  ...setting<ConnectorInput>({
  schema: connectorInput,
  secret: true,
  store(value, key, previous) {
    const kept = storedConnector.safeParse(previous);
    const keptCrm = storedConnectorView.safeParse(previous).data?.crmUrl;
    const url = value.crmUrl ?? value.url;
    const sameDestination = kept.success && kept.data.type === value.type && kept.data.url === url && keptCrm === value.crmUrl;
    const token = value.token ? encryptSecret(value.token, key) : sameDestination ? kept.data.token : undefined;
    if (token === undefined) throw new ApiError(400, "token_required", "When the connector address or type changes, enter the token again.");
    return {
      type: value.type,
      url,
      token,
      ...(value.crmUrl !== undefined && { crmUrl: value.crmUrl }),
      ...(value.channelSessionId !== undefined && { channelSessionId: value.channelSessionId }),
      ...(value.channelLabel !== undefined && { channelLabel: value.channelLabel }),
    };
  },
  view(stored) {
    if (isWaha(stored)) return { type: "waha" };
    const parsed = storedConnectorView.safeParse(stored);
    if (!parsed.success) return null;
    const { type, url, crmUrl, channelSessionId, channelLabel } = parsed.data;
    return { type, url, token: CONFIGURED, ...(crmUrl !== undefined && { crmUrl }), ...(channelSessionId !== undefined && { channelSessionId }), ...(channelLabel !== undefined && { channelLabel }) };
  },
  }),
};

// `timeoutSeconds` controls response timeout from 1 up to the cap. Omit it to use the default, including for
// previously saved lists. Reads always return the effective timeout. `events` controls what the webhook gets
// outside the call (`call.report`, the per-call report). Absence means no subscriptions by default. Reads
// return the list, which is empty if nothing was requested.
const webhooks = setting<Array<{ name: string; url: string; token?: string; timeoutSeconds?: number; events?: string[] }>>({
  schema: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        url: httpUrl,
        token: z.string().trim().min(1).max(500).optional(),
        timeoutSeconds: z.number().int().min(WEBHOOK_MIN_TIMEOUT_SECONDS).max(WEBHOOK_MAX_TIMEOUT_SECONDS).optional(),
        events: z
          .array(z.enum(WEBHOOK_EVENTS))
          .max(WEBHOOK_EVENTS.length)
          .refine((events) => new Set(events).size === events.length, "webhook events must be unique")
          .optional(),
      }),
    )
    .max(50)
    .refine((hooks) => new Set(hooks.map((hook) => hook.name)).size === hooks.length, "webhook names must be unique"),
  secret: true,
  store(value, key, previous) {
    const kept = storedHooks.safeParse(previous);
    // Match each item by both name and address. A new address or renamed item without a token stays without
    // one. The token is optional and is never copied to another destination.
    const before = kept.success ? kept.data : [];
    return value.map((hook) => {
      const token = hook.token ? encryptSecret(hook.token, key) : before.find((old) => old.name === hook.name && old.url === hook.url)?.token;
      return { name: hook.name, url: hook.url, ...(token !== undefined && { token }), ...(hook.timeoutSeconds !== undefined && { timeoutSeconds: hook.timeoutSeconds }), ...(hook.events !== undefined && hook.events.length > 0 && { events: hook.events }) };
    });
  },
  view(stored) {
    const parsed = storedHooks.safeParse(stored);
    return (parsed.success ? parsed.data : []).map((hook) => ({
      name: hook.name,
      url: hook.url,
      token: { configured: hook.token !== undefined },
      timeoutSeconds: hook.timeoutSeconds ?? WEBHOOK_DEFAULT_TIMEOUT_SECONDS,
      events: hook.events ?? [],
    }));
  },
});

// Call analysis and outcome use a brain and a model from its cached list. Absent means use the agent's
// engine as before. An unpriced model needs `acceptUnmeasured: true`, which the panel sends after the
// warning. Its cost cannot be measured, so run it only for an agent with a cap. Do not store
// `acceptUnmeasured` because it applies only to this request. The routine checks the current price when
// reading.
const analysisBrainInput = z.object({ brain: z.string().trim().min(1).max(100), model: z.string().trim().min(1).max(300), acceptUnmeasured: z.boolean().optional() });
const analysisBrain: Setting = {
  ...setting<z.infer<typeof analysisBrainInput>>({
    schema: analysisBrainInput,
    secret: false,
    store: (value) => ({ brain: value.brain, model: value.model }),
    view: (stored) => z.object({ brain: z.string(), model: z.string() }).safeParse(stored).data ?? null,
  }),
  async check(input, q) {
    const parsed = analysisBrainInput.safeParse(input);
    // `store` reports malformed input and includes the field path.
    if (parsed.success) await checkAnalysisBrain(q, parsed.data);
  },
};

// Call summary as a note in CRM (#330, slice 3). Enable only when `deskcomm` points to CRM. Otherwise the
// setting would show "ligado" without delivering anything. Disabling always works.
const crmCallNote: Setting = {
  ...plain(z.boolean()),
  fallback: false,
  async check(input, q) {
    if (input !== true) return;
    const stored = await q.one<{ value: unknown }>("select value from settings where key = 'whatsapp.connector'");
    const connector = storedConnectorView.safeParse(stored?.value);
    if (!connector.success || connector.data.type !== "deskcomm" || connector.data.crmUrl === undefined) {
      throw new ApiError(409, "crm_connector_required", "Connect the DeskcommCRM connector with the CRM address before sending call summaries to it.");
    }
  },
};

/** Definition of the key, or `undefined` for an unknown key. Arbitrary settings are unsupported. */
export async function settingDefinition(key: string): Promise<Setting | undefined> {
  const engines = await listEngines();
  const definitions: Record<string, Setting> = {
    // The pipeline is never an agent's engine (slice 5b-1) or the default for new agents.
    "engine.default": plain(z.string().refine((id) => engines.some((engine) => engine.id === id && engine.assembled !== true), "unknown voice engine")),
    "whatsapp.connector": connector,
    // Default to `false` so sending to the caller requires human confirmation because caller ID can be
    // spoofed.
    "whatsapp.trust_caller_id": plain(z.boolean()),
    // Default to `false` so the end-of-call notice through WhatsApp starts disabled.
    "whatsapp.notify_owner_on_call_end": plain(z.boolean()),
    "webhooks.allowed": webhooks,
    [CRM_CALL_NOTE_SETTING]: crmCallNote,
    // What happens when nobody answers an approval request. Default to `denied`. The operator makes this
    // choice, rather than the IA model.
    "approvals.default_on_timeout": plain(z.enum(["denied", "approved"])),
    "recording_notice.text": plain(z.string().trim().min(1).max(500)),
    // Classify each call outcome using the agent's engine. Off by default because it makes one paid provider
    // request per call, at the owner's discretion.
    [OUTCOME_SETTING]: { ...plain(z.boolean()), fallback: false },
    // Analyze each call at the end for score, lead temperature, and objections. Off by default. Analysis
    // adds length to the same paid request as outcome classification, at the owner's discretion.
    [ANALYSIS_SETTING]: { ...plain(z.boolean()), fallback: false },
    // Call analysis uses a brain and model. If absent, use the agent's engine as before.
    "calls.analysis_brain": analysisBrain,
    // Transcribe a call recording without a transcript on request. Off by default. The recording goes to the
    // engine provider and the transcription incurs a charge.
    [TRANSCRIPTION_SETTING]: { ...plain(z.boolean()), fallback: false },
    // Automatically transcribe calls ending without speech. Off by default because each triggers a paid
    // provider request without operator intervention. It requires the transcription setting above.
    [AUTO_TRANSCRIPTION_SETTING]: { ...plain(z.boolean()), fallback: false },
    "network.public_ip": plain(z.ipv4()),
    // Concurrent inbound carrier calls. Use the factory cap when absent.
    [INBOUND_LIMIT_SETTING]: { ...plain(inboundLimitSchema), fallback: DEFAULT_INBOUND_LIMIT },
    // Voicemail settings: disabled by default, maximum message length in seconds, and language of the
    // recorded notice. Use factory values when absent.
    [VOICEMAIL_ENABLED_SETTING]: { ...plain(z.boolean()), fallback: false },
    [VOICEMAIL_MAX_SECONDS_SETTING]: { ...plain(voicemailMaxSecondsSchema), fallback: DEFAULT_VOICEMAIL_MAX_SECONDS },
    [VOICEMAIL_LANGUAGE_SETTING]: { ...plain(voicemailLanguageSchema), fallback: DEFAULT_VOICEMAIL_LANGUAGE },
  };
  // One key per engine that needs one. Adding an engine to the directory adds its setting without edits
  // here.
  for (const engine of engines) if (!engine.keyless) definitions[engineKeySetting(engine.id)] = { ...secretText, engine };
  // Choose where outcome classification runs per engine for operators using a paid OpenAI-compatible
  // provider. Real-time voice continues to use the original provider. Without a setting, requests use the
  // engine's default address, model, and key.
  for (const engine of engines) if (!engine.keyless && engine.classifyTarget) definitions[engineClassifyTargetSetting(engine.id)] = classifyTargetOf(engine);
  return Object.hasOwn(definitions, key) ? definitions[key] : undefined;
}
