// Agent tests (item 7 of the Vapi research, section 5.2 of
// docs/specs/2026-11-21-testes-do-agente.md). Defines the test format, the per-turn judge, and the
// configuration snapshot. These pure functions do not call the database, engine, or tools.
import { createHash } from "node:crypto";
import { z } from "zod";

/** How to check a tool argument. Only fields named in the test are checked. */
export type ArgMatcher = { equals: string | number | boolean | null } | { contains: string } | { present: true };

export interface ToolExpectation {
  /** Nome da ferramenta, como em `agents.tools`. */
  tool: string;
  /** Check specified fields only. Other fields can have any value. */
  args?: Record<string, ArgMatcher>;
  /** What the test returns to the model in place of a tool result. Tests never run the tool. */
  result: unknown;
}

export interface TurnExpectation {
  /** Each expected tool call must occur in this turn, in any order. */
  tools?: ToolExpectation[];
  /** Defaults to `true`: calling another tool fails the test. */
  onlyThese?: boolean;
  /** Tools that must not be called. */
  forbid?: string[];
  /** Excerpts the agent's speech must contain. */
  says?: string[];
  /** Excerpts the agent's speech must omit. */
  saysNot?: string[];
}

/** A turn: what the caller says (`user`, 1 to 1 000 characters) and the expected agent behavior. */
export interface AgentTestTurn {
  user: string;
  expect?: TurnExpectation;
}
/** De 1 a 12 turnos. */
export type AgentTestTurns = AgentTestTurn[];

export const AGENT_TEST_MAX_TURNS = 12;
export const AGENT_TEST_MAX_USER_CHARACTERS = 1000;

const text = z.string().min(1);
const argMatcher = z.union([
  z.strictObject({ equals: z.union([z.string(), z.number(), z.boolean(), z.null()]) }),
  z.strictObject({ contains: text }),
  z.strictObject({ present: z.literal(true) }),
]);
const toolExpectation = z.strictObject({
  tool: text,
  args: z.record(z.string(), argMatcher).optional(),
  // Required. Without a scripted response the model would receive a refusal for the tool with no
  // response.
  result: z.custom<unknown>((value) => value !== undefined, { message: "result is required" }),
});
const turnExpectation = z.strictObject({
  tools: z.array(toolExpectation).optional(),
  onlyThese: z.boolean().optional(),
  forbid: z.array(text).optional(),
  says: z.array(text).optional(),
  saysNot: z.array(text).optional(),
});
const agentTestTurn = z.strictObject({
  // Whitespace-only speech counts as empty because the engine would receive nothing.
  user: z.string().max(AGENT_TEST_MAX_USER_CHARACTERS).refine((value) => value.trim().length > 0, { message: "user must not be empty" }),
  expect: turnExpectation.optional(),
});

/**
 * Stored test format (`agent_tests.turns`). The database does not interpret it. Both readers and
 * writers use this schema.
 */
export const agentTestTurns: z.ZodType<AgentTestTurns> = z.array(agentTestTurn).min(1).max(AGENT_TEST_MAX_TURNS);

/** O que aconteceu num turno: as ferramentas que o modelo pediu (com os argumentos como vieram) e a fala dele. */
export interface HappenedTurn {
  /** `args` as delivered by the engine: an object or JSON text sent by the provider. */
  tools: { name: string; args: unknown }[];
  says: string;
}

/** The closed vocabulary for test failures. */
export const TURN_FAILURE_REASONS = ["tool_missing", "tool_unexpected", "tool_forbidden", "args_mismatch", "args_invalid_json", "text_missing", "text_forbidden"] as const;
export type TurnFailureReason = (typeof TURN_FAILURE_REASONS)[number];

/** A failure with expected and actual values for the panel to show side by side. */
export interface TurnFailure {
  reason: TurnFailureReason;
  detail: { expected: unknown; got: unknown };
}

export interface TurnVerdict {
  passed: boolean;
  failures: TurnFailure[];
}

/** Ignores case and accents by using `NFD` and removing combining marks. */
const folded = (value: string): string => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

type ParsedArgs = { ok: true; value: Record<string, unknown> } | { ok: false; raw: string };

function parseArgs(args: unknown): ParsedArgs {
  let value = args;
  if (typeof args === "string") {
    try {
      value = JSON.parse(args);
    } catch {
      return { ok: false, raw: args };
    }
  }
  // Missing and non-object arguments have no fields, so each specified field is missing.
  return { ok: true, value: value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {} };
}

function matches(matcher: ArgMatcher, value: unknown): boolean {
  if ("equals" in matcher) return (typeof value === "string" ? value.trim() : value) === matcher.equals;
  if ("contains" in matcher) return typeof value === "string" && folded(value).includes(folded(matcher.contains));
  return value !== undefined && value !== null && !(typeof value === "string" && value.trim() === "");
}

function argsMatch(expected: Record<string, ArgMatcher> | undefined, got: Record<string, unknown>): boolean {
  return Object.entries(expected ?? {}).every(([field, matcher]) => matches(matcher, got[field]));
}

/**
 * Checks a turn. With no expectation, the default allows any speech and no tool calls because the
 * runner has no scripted response to return. Each expected tool matches a call of the same name.
 * When several calls share that name, take the first with matching arguments. A call with the
 * expected name and wrong arguments fails the argument check and is not also counted as unexpected.
 */
export function judgeTurn(expect: TurnExpectation | undefined, happened: HappenedTurn): TurnVerdict {
  const failures: TurnFailure[] = [];
  const calls = happened.tools.map((call) => ({ ...call, parsed: parseArgs(call.args), used: false }));
  const forbidden = new Set(expect?.forbid ?? []);

  for (const wanted of expect?.tools ?? []) {
    const sameName = calls.filter((call) => !call.used && call.name === wanted.tool);
    const hit = sameName.find((call) => call.parsed.ok && argsMatch(wanted.args, call.parsed.value));
    if (hit) {
      hit.used = true;
      continue;
    }
    const first = sameName[0];
    if (!first) {
      failures.push({ reason: "tool_missing", detail: { expected: { tool: wanted.tool, args: wanted.args ?? {} }, got: happened.tools.map((call) => call.name) } });
      continue;
    }
    first.used = true;
    if (!first.parsed.ok) failures.push({ reason: "args_invalid_json", detail: { expected: { tool: wanted.tool, args: wanted.args ?? {} }, got: first.parsed.raw } });
    else failures.push({ reason: "args_mismatch", detail: { expected: { tool: wanted.tool, args: wanted.args ?? {} }, got: { tool: first.name, args: first.parsed.value } } });
  }

  for (const call of calls) {
    if (forbidden.has(call.name)) {
      failures.push({ reason: "tool_forbidden", detail: { expected: { forbid: [...forbidden] }, got: { tool: call.name, args: call.parsed.ok ? call.parsed.value : call.parsed.raw } } });
    } else if (!call.used && (expect?.onlyThese ?? true)) {
      failures.push({ reason: "tool_unexpected", detail: { expected: (expect?.tools ?? []).map((tool) => tool.tool), got: { tool: call.name, args: call.parsed.ok ? call.parsed.value : call.parsed.raw } } });
    }
  }

  const said = folded(happened.says);
  for (const snippet of expect?.says ?? []) {
    if (!said.includes(folded(snippet))) failures.push({ reason: "text_missing", detail: { expected: snippet, got: happened.says } });
  }
  for (const snippet of expect?.saysNot ?? []) {
    if (said.includes(folded(snippet))) failures.push({ reason: "text_forbidden", detail: { expected: snippet, got: happened.says } });
  }

  return { passed: failures.length === 0, failures };
}

/** The tool as received by the engine (`ToolSpec` from `@deskvoice/voice-engine`). */
export interface ConfigHashTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** JSON with keys sorted so the same object always produces the same text. Preserve array order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Snapshot of model inputs: the assembled instructions, tools in the order offered, engine, model,
 * and language. Hashes it as hexadecimal sha256. A different hash from the previous run means the
 * configuration changed.
 */
export function configHash(input: { instructions: string; tools: readonly ConfigHashTool[]; engine: string; model: string | null; language: string }): string {
  const picked = {
    instructions: input.instructions,
    tools: input.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
    engine: input.engine,
    model: input.model,
    language: input.language,
  };
  return createHash("sha256").update(canonical(picked)).digest("hex");
}
