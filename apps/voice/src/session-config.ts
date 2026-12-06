// Shared engine session assembly for agent tools and configuration (section 5.4 of
// docs/specs/2026-11-21-testes-do-agente.md, slice 7b). Both calls (`call-session.ts`) and agent
// tests (`agent-test.ts`) use it. A check enforces that the same agent's sessions differ only in
// `mode`.
//
// This module never executes or imports `runTool`. The agent test runner imports it and is checked
// by `fences/agent-test-runs-no-tool.test.ts`.
import { rememberedBlock, spokenLanguageOf, type SpokenLanguage, type OrgQuery, type RememberedItem } from "@deskvoice/core";
import { loadMcpServers, MCP_SERVERS_KEY, mcpToolFingerprint, mcpTools, TRANSFER_TO_AGENT, toSpec, type HandoffTarget, type RegisteredMcpServer, type Tool } from "@deskvoice/tools";
import { SIMULATED_PREFIX, type VoiceSessionConfig } from "@deskvoice/voice-engine";
import { messageOf, type Logger } from "./log";

/** Engine key stored in the organization's `settings`. */
export const engineKeySetting = (engineId: string): string => `engine.${engineId}.api_key`;

/** Operator-authored recording notice in the organization's `settings`. */
export const RECORDING_NOTICE_SETTING = "recording_notice.text";
/** The notice used when the operator has not specified one. */
export const DEFAULT_RECORDING_NOTICE = "A virtual assistant is handling this call, and a record of the conversation is kept.";
const RECORDING_NOTICES: Record<SpokenLanguage, string> = {
  "pt-BR": "Esta ligação é atendida por uma assistente virtual e a conversa fica registrada.",
  en: DEFAULT_RECORDING_NOTICE,
  es: "Un asistente virtual atiende esta llamada y la conversación queda registrada.",
};

/** The operator's notice takes precedence over the notice in the agent's language. */
export const recordingNoticeOf = (stored: unknown, language: string): string =>
  typeof stored === "string" && stored.trim() !== "" ? stored.trim() : RECORDING_NOTICES[spokenLanguageOf(language)];

/**
 * Inbound calls open with the recording notice followed by the agent greeting. Engines speak it at
 * connect. Agent tests use the same opening.
 */
export const inboundOpening = (notice: string, greeting: string | null | undefined): string => [notice, greeting?.trim()].filter(Boolean).join(" ");

/** Handoff information added to the receiving agent's instructions: sender, reason, and summary. */
export interface HandoffNote {
  fromName: string;
  reason: string;
  summary: string;
}

// Agent name and role come from configuration. Still normalize to a single line so an incorrectly
// entered value cannot insert a paragraph.
export const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();

/**
 * Put handoff reason and summary in memory block items. `composeInstructions` and handoff budget
 * both use the same list, so measured bytes equal the sent text.
 */
export function handoffItems(handoff: Pick<HandoffNote, "reason" | "summary">): RememberedItem[] {
  return [
    { label: "reason", text: handoff.reason },
    { label: "summary", text: handoff.summary },
  ];
}

/**
 * Builds engine instructions. With no destinations or handoff, send the original agent instructions
 * byte for byte. With destinations, append each permitted agent on one line with name and role. A
 * handoff adds the sender and puts reason and summary in the delimited, escaped `rememberedBlock`
 * (record 0020). That model-generated text derived from caller speech is data. Destinations and
 * tools remain from the database. Number memory (`memory`, slice 6) from `loadCallerMemory` joins
 * the same block after any reason and summary. If no items exist, omit the block. A simulated
 * script (`simulated:` followed by JSON) passes through as written because appended text would
 * break the engine's `JSON.parse`. Tests inspect the assembled instructions using an engine that
 * captures them.
 */
export function composeInstructions(base: string, targets: readonly HandoffTarget[], handoff?: HandoffNote, memory: readonly RememberedItem[] = []): string {
  if (base.startsWith(SIMULATED_PREFIX)) return base;
  const parts = [base];
  if (targets.length > 0) {
    parts.push(
      [
        "Agents you can hand the call to with transfer_to_agent, by exact name:",
        ...targets.map((target) => `- ${oneLine(target.name)}${target.roleLabel?.trim() ? ` (${oneLine(target.roleLabel)})` : ""}`),
      ].join("\n"),
    );
  }
  if (handoff) {
    parts.push(
      [
        `Agent ${oneLine(handoff.fromName)} handed this call to you and is no longer on the line. The caller has heard the recording notice and your handoff greeting. Use the handoff reason and summary to continue without asking the caller to repeat themselves.`,
        rememberedBlock([...handoffItems(handoff), ...memory]),
      ].join("\n"),
    );
  } else if (memory.length > 0) {
    parts.push(rememberedBlock(memory));
  }
  return parts.join("\n\n");
}

/** Agent fields used to assemble a session. */
export interface SessionAgent {
  voice_id: string | null;
  language: string;
  vocabulary: string[];
  listening_environment: "normal" | "noisy";
}

export interface EnabledToolsInput {
  /** As ferramentas instaladas. */
  installed: Map<string, Tool>;
  /** As marcadas no agente (`agents.tools`). */
  names: readonly string[];
  /** Verified handoff destinations (`handoffTargetsOf`). */
  targets: readonly HandoffTarget[];
  /** Whether this channel can transfer to a person. WhatsApp cannot transfer. */
  canTransfer: boolean;
  /** Whether this call has already returned from an unanswered transfer. */
  returned: boolean;
  /**
   * MCP servers for the call's organization (`loadMcpServers` reads them with its `OrgQuery`). When
   * absent, keep the existing session tools.
   */
  mcpServers?: readonly RegisteredMcpServer[];
  log: Logger;
}

/**
 * MCP tools offered to the engine under `<servidor>__<ferramenta>`. Include only snapshot entries
 * approved by the operator (`allowed`), in the supported subset (`supported`), and still matching
 * the approved fingerprint. If the saved name, description, or schema changed, hide the tool until
 * the operator selects it again.
 */
function markedMcpTools(servers: readonly RegisteredMcpServer[], log: Logger): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  for (const server of servers) {
    const unchanged = server.tools.filter((snapshot) => {
      if (!snapshot.allowed || !snapshot.supported) return false;
      if (mcpToolFingerprint(snapshot) === snapshot.fingerprint) return true;
      log("error", "MCP tool changed since the operator marked it; ignoring it", { server: server.slug, tool: snapshot.name });
      return false;
    });
    for (const tool of mcpTools({ ...server, tools: unchanged })) tools.set(tool.name, tool);
  }
  return tools;
}

/**
 * Loads MCP servers for the organization of `q` as `mcpServers` for `enabledToolsFor` (section 5.4
 * of docs/specs/2026-11-22-ferramentas-de-fora-mcp.md). Session assembly reads once per segment at
 * opening. Tool calls use that snapshot, and later calls read the current selections. Both calls
 * and agent tests use this loader. If validation or secret decryption fails, use only local tools
 * and log the failure without stopping the segment.
 */
export async function sessionMcpServers(q: OrgQuery, secretKey: Buffer | undefined, log: Logger): Promise<RegisteredMcpServer[]> {
  try {
    if (secretKey) return await loadMcpServers(q, secretKey);
    // No key means secrets cannot be decrypted. Without any server configured, there is nothing to
    // open.
    const stored = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [q.organizationId, MCP_SERVERS_KEY]);
    if (stored === null || stored.value === null) return [];
    throw new Error("no secret key to open the MCP servers");
  } catch (error) {
    log("error", "could not read the MCP servers; the session opens without MCP tools", { error: messageOf(error) });
    return [];
  }
}

/** Tools offered to the agent's engine. */
export function enabledToolsFor({ installed, names, targets, canTransfer, returned, mcpServers = [], log }: EnabledToolsInput): Map<string, Tool> {
  const enabled = new Map<string, Tool>();
  // MCP tools, like local ones, require the tool name in `agents.tools` and active on its server.
  // Local tools come first. The `__` check prevents naming collisions with local tools.
  const mcp = markedMcpTools(mcpServers, log);
  for (const name of names) {
    const tool = installed.get(name) ?? mcp.get(name);
    // Hide the transfer tool on unsupported channels such as WhatsApp. Its description asks the
    // agent to announce a transfer before invoking it, so offering it would give a misleading
    // promise. Hide it on returns to prevent transfer loops.
    if (name === "transfer_to_human" && (!canTransfer || returned)) continue;
    // Hide tools missing a required component, such as agenda without a client. Otherwise the
    // engine would try it on each booking call and only learn that it is disabled.
    if (tool?.available === false) continue;
    // The handoff tool is enabled by the destination list instead of a separate selection.
    if (tool?.offeredBySession === true) continue;
    if (tool) enabled.set(name, tool);
    else log("error", "agent enables a tool that is not installed; ignoring it", { tool: name });
  }
  // With no valid handoff destination, hide the tool and leave engine configuration as before.
  const handoffTool = installed.get(TRANSFER_TO_AGENT);
  if (targets.length > 0 && handoffTool) enabled.set(TRANSFER_TO_AGENT, handoffTool);
  return enabled;
}

/**
 * Engine session configuration. An absent `mode` means a normal audio call. Agent tests request
 * `text`, the one difference.
 */
export function sessionConfig(
  agent: SessionAgent,
  instructions: string,
  greeting: string | undefined,
  enabled: Map<string, Tool>,
  mode?: VoiceSessionConfig["mode"],
): VoiceSessionConfig {
  return {
    instructions,
    greeting,
    voiceId: agent.voice_id ?? undefined,
    language: agent.language,
    tools: [...enabled.values()].map(toSpec),
    // Speech recognition hints. If empty, preserve the provider request.
    vocabulary: agent.vocabulary,
    // `normal` keeps existing provider settings. `noisy` adjusts speech detection.
    listeningEnvironment: agent.listening_environment,
    // Only the test sets this field. Calls omit it to preserve the existing configuration.
    ...(mode !== undefined && { mode }),
  };
}
