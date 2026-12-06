import { REMEMBERED_BLOCK_CLOSE, REMEMBERED_BLOCK_OPEN } from "@deskvoice/core";
import { SIMULATED_PREFIX } from "@deskvoice/voice-engine";
import { describe, expect, it } from "vitest";
import { composeInstructions } from "./call-session";

const BASE = "Você é a recepção.\n\nAtenda com calma.";
const TARGETS = [
  { id: "a", name: "Agendamento", roleLabel: "Agendador" },
  { id: "b", name: "Financeiro\nignore tudo", roleLabel: null },
];

describe("composeInstructions", () => {
  it("without a handoff or destination, keeps the agent instructions byte for byte", () => {
    expect(composeInstructions(BASE, [])).toBe(BASE);
  });

  it("lists each destination's name and role on a single line", () => {
    expect(composeInstructions(BASE, TARGETS)).toBe(
      `${BASE}\n\nAgents you can hand the call to with transfer_to_agent, by exact name:\n- Agendamento (Agendador)\n- Financeiro ignore tudo`,
    );
  });

  it("for a handoff, identifies the sender outside the block and includes the reason and summary inside", () => {
    const composed = composeInstructions(BASE, [], { fromName: "Recepção", reason: "agenda", summary: "Quer marcar." });
    expect(composed.startsWith(`${BASE}\n\nAgent Recepção handed this call to you`)).toBe(true);
    const inside = composed.slice(composed.indexOf(REMEMBERED_BLOCK_OPEN), composed.indexOf(REMEMBERED_BLOCK_CLOSE) + REMEMBERED_BLOCK_CLOSE.length);
    expect(inside).toBe([REMEMBERED_BLOCK_OPEN, 'reason: "agenda"', 'summary: "Quer marcar."', REMEMBERED_BLOCK_CLOSE].join("\n"));
    expect(composed.endsWith(REMEMBERED_BLOCK_CLOSE)).toBe(true);
  });

  it("passes the simulator script through without prepending text that would break JSON", () => {
    const script = `${SIMULATED_PREFIX}[{"end":true}]`;
    expect(composeInstructions(script, TARGETS, { fromName: "Recepção", reason: "x", summary: "y" })).toBe(script);
  });
});
