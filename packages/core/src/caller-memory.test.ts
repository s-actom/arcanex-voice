import { describe, expect, it } from "vitest";
import { CALLER_MEMORY_MAX_CHARS, fitCallerMemory, maskPhoneNumbers } from "./caller-memory";
import { rememberedBlock, type RememberedItem } from "./remembered-text";

const CALLER = "+5531922221111";

describe("maskPhoneNumbers", () => {
  it("replaces the number from the current call with `this number`", () => {
    expect(maskPhoneNumbers(`Retornar para ${CALLER}: não conseguiu marcar`, CALLER)).toBe("Retornar para this number: não conseguiu marcar");
  });

  it("replaces other E.164 numbers with `[number]`, including numbers that start with the caller's number", () => {
    expect(maskPhoneNumbers("Ligar para +5531900000000 ou +442071838750", CALLER)).toBe("Ligar para [number] ou [number]");
    expect(maskPhoneNumbers(`Retornar para ${CALLER}9`, CALLER)).toBe("Retornar para [number]");
  });

  it("leaves text without a number unchanged", () => {
    const text = "Confirmar o retorno de terça, às 14h, sala 12.";
    expect(maskPhoneNumbers(text, CALLER)).toBe(text);
  });
});

describe("fitCallerMemory with the handoff reason and summary first", () => {
  const notes = Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, text: `${i}`.padEnd(100, "x") }));
  const followUps = [{ id: "p0", title: "Retornar para this number: confirmar o horário" }];
  const lead: RememberedItem[] = [
    { label: "motivo", text: "m".repeat(300) },
    // A summary can reach 1,000 characters, but a 300-character reason and 1,000-character summary take
    // 1,606 with fixed wording and markers. That exceeds the 1,500 limit before notes are added, as in the
    // next case.
    { label: "resumo", text: "r".repeat(600) },
  ];

  it("measures the entire block against the cap, drops the oldest note first, and keeps the lead intact", () => {
    // The memory fits by itself but exceeds the limit once the lead is added.
    expect(fitCallerMemory(notes, followUps)?.noteIds).toHaveLength(10);
    const fitted = fitCallerMemory(notes, followUps, lead);
    if (!fitted) throw new Error("some memory should fit");
    const block = rememberedBlock([...lead, ...fitted.items]);
    expect(block.length).toBeLessThanOrEqual(CALLER_MEMORY_MAX_CHARS);
    expect(fitted.chars).toBe(block.length);
    // `items` excludes the lead. Only the newest notes remain, and another note would exceed the cap.
    expect(fitted.items.map((item) => item.label)).not.toContain("motivo");
    const kept = fitted.noteIds.length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(10);
    expect(fitted.noteIds).toEqual(notes.slice(0, kept).map((note) => note.id));
    expect(fitted.followUpIds).toEqual(["p0"]);
    expect(fitted.notes).toEqual(notes.slice(0, kept));
    expect(fitted.followUps).toEqual(followUps);
    const oneMore = [...lead, ...notes.slice(0, kept + 1).map((note) => ({ label: "nota", text: note.text })), { label: "pendência", text: followUps[0]?.title ?? "" }];
    expect(rememberedBlock(oneMore).length).toBeGreaterThan(CALLER_MEMORY_MAX_CHARS);
  });

  it("with a reason of 300 and a summary of 1 000, the lead alone exceeds the cap and no memory fits", () => {
    const longest: RememberedItem[] = [
      { label: "motivo", text: "m".repeat(300) },
      { label: "resumo", text: "r".repeat(1000) },
    ];
    expect(rememberedBlock(longest).length).toBeGreaterThan(CALLER_MEMORY_MAX_CHARS);
    expect(fitCallerMemory(notes, followUps, longest)).toBeNull();
  });

  it("returns the same result as before when there is no lead", () => {
    const fitted = fitCallerMemory(notes, followUps);
    expect(fitted?.chars).toBe(rememberedBlock(fitted?.items ?? []).length);
  });
});
