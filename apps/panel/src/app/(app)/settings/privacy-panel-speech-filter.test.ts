import { describe as group, expect, it } from "vitest";
import en from "../../../i18n/en/privacy";
import es from "../../../i18n/es/privacy";
import ptBR from "../../../i18n/pt-BR/privacy";
import { describe, type Entry } from "./privacy-panel";

const receipt = (provider: string): Entry => ({
  id: "1",
  at: "2026-11-17T11:00:00.000Z",
  kind: "decision_model_provider_confirmed",
  // If the person left the team, use the name stored in the receipt at the time of confirmation.
  actorName: null,
  payload: { decisionModel: "jev", provider, confirmedByName: "Ana" },
});

group("o recibo do filtro de fala no Registro da privacidade", () => {
  it("Names who confirmed that the filter sends call text to TypeSafe in all three languages", () => {
    expect(describe(receipt("typesafe"), ptBR, "pt-BR")).toBe("Ana confirmou que o filtro de fala manda o texto da ligação para TypeSafe.");
    expect(describe(receipt("typesafe"), en, "en")).toBe("Ana confirmed that the speech filter sends the call's text to TypeSafe.");
    expect(describe(receipt("typesafe"), es, "es")).toBe("Ana confirmó que el filtro de habla envía el texto de la llamada a TypeSafe.");
    // When no provider display name is known, show the stored value.
    expect(describe(receipt("acme"), ptBR, "pt-BR")).toContain("para acme.");
  });
});
