import { describe, expect, it } from "vitest";
import ptBR from "../../../../i18n/pt-BR/speech-filter";
import { noticeOf } from "../speech-filter/notice";
import { objectionKeyFor } from "./objection-key";
import { GUIDED_ENGINES, needsConfirmation, offeredModels, type DecisionModelView } from "./rules";

const jev: DecisionModelView = { id: "jev", label: "Jev", provider: "typesafe", processingLocation: { kind: "undeclared" }, keyless: false, key: { configured: true } };
// Jev as returned by the route since #395, with a sourced country.
const jevUS: DecisionModelView = {
  ...jev,
  processingLocation: { kind: "country", country: "US", source: { url: "https://typesafe.ai/legal/privacy-policy", checkedOn: "2026-11-16" } },
};
const local: DecisionModelView = { id: "local", label: "Local", provider: "local", processingLocation: { kind: "this-server" }, keyless: true, key: { configured: false } };

describe("a tela de analistas", () => {
  it("Offers only installed models with a key and keeps the saved model visible if its key is missing", () => {
    const keyless = { ...jev, key: { configured: false } };
    expect(offeredModels([jev, local], null).map((model) => model.id)).toEqual(["jev", "local"]);
    expect(offeredModels([keyless, local], null).map((model) => model.id)).toEqual(["local"]);
    expect(offeredModels([keyless, local], "jev").map((model) => model.id)).toEqual(["jev", "local"]);
  });

  it("Requests provider confirmation for new analysts, changed models, and models never confirmed, with an exception for server-local models", () => {
    const at = "2026-11-17T11:00:00.000Z";
    expect(needsConfirmation(jev, null)).toBe(true);
    expect(needsConfirmation(jev, { decisionModel: "local", providerConfirmedAt: null })).toBe(true);
    expect(needsConfirmation(jev, { decisionModel: "jev", providerConfirmedAt: null })).toBe(true);
    expect(needsConfirmation(jev, { decisionModel: "jev", providerConfirmedAt: at })).toBe(false);
    expect(needsConfirmation(local, null)).toBe(false);
  });

  it("Current Jev (US, with a source) asks for confirmation and shows the country alongside the source", () => {
    expect(needsConfirmation(jevUS, null)).toBe(true);
    expect(needsConfirmation(jevUS, { decisionModel: "jev", providerConfirmedAt: null })).toBe(true);
    expect(needsConfirmation(jevUS, { decisionModel: "jev", providerConfirmedAt: "2026-11-17T11:00:00.000Z" })).toBe(false);
    const withCountry = noticeOf(ptBR, jevUS, "pt-BR");
    expect(withCountry.lines).toContain("O serviço da TypeSafe é hospedado nos Estados Unidos.");
    expect(withCountry.sources.map((source) => source.url)).toContain("https://typesafe.ai/legal/privacy-policy");
    const withoutSource = noticeOf(ptBR, jev, "pt-BR");
    expect(withoutSource.lines.join(" ")).not.toMatch(/estados unidos/i);
  });

  it("Gemini Live skips guidance. OpenAI Realtime and the simulated engine receive it", () => {
    expect(GUIDED_ENGINES).not.toContain("gemini-live");
    expect(GUIDED_ENGINES).toEqual(expect.arrayContaining(["openai-realtime", "simulated"]));
  });

  it("Builds a unique lowercase objection key from the label, strips accents, and reserves none", () => {
    expect(objectionKeyFor("Preço", [])).toBe("preco");
    expect(objectionKeyFor("  Prazo de entrega!  ", [])).toBe("prazo_de_entrega");
    expect(objectionKeyFor("Preço", ["preco"])).toBe("preco_2");
    expect(objectionKeyFor("Preço", ["preco", "preco_2"])).toBe("preco_3");
    expect(objectionKeyFor("None", [])).toBe("none_2");
    expect(objectionKeyFor("???", [])).toBe("objecao");
    const long = objectionKeyFor("x".repeat(40), ["x".repeat(30)]);
    expect(long).toBe(`${"x".repeat(28)}_2`);
    for (const key of [long, objectionKeyFor("Ação já", [])]) expect(key).toMatch(/^[a-z0-9_]{1,30}$/);
  });
});
