import { describe, expect, it } from "vitest";
import { InvalidFragment, parseFragment } from "./fragment";

const fragment = (frontmatter: string, body: string) => `---\n${frontmatter}\n---\n\n${body}\n`;
const VALID = "impact: new_capability\nsection: added\ntitle: O agente transfere a ligação";

describe("parseFragment", () => {
  it("accepts English action headings and author credits", () => {
    const text = fragment(
      VALID.replace("new_capability", "operator_action"),
      "The port changed. Credit: Gonçalo Ferro.\n\n## Action required\n\nOpen TCP port 9093.",
    );
    expect(parseFragment("english.md", text)).toMatchObject({
      body: "The port changed. Credit: Gonçalo Ferro.",
      attention: "Open TCP port 9093.",
    });
  });

  it("parses a valid fragment", () => {
    expect(parseFragment("a.md", fragment(VALID, "Agora dá para transferir.\nCrédito: Gonçalo Ferro."))).toEqual({
      file: "a.md",
      impact: "new_capability",
      section: "added",
      title: "O agente transfere a ligação",
      body: "Agora dá para transferir.\nCrédito: Gonçalo Ferro.",
      attention: null,
    });
  });

  it("separates the attention block from the body", () => {
    const parsed = parseFragment(
      "a.md",
      fragment(VALID.replace("new_capability", "operator_action"), "Mudou a porta. Crédito: Gonçalo Ferro.\n\n## Requer atenção\n\nLibere a porta 9093 no firewall."),
    );
    expect(parsed.body).toBe("Mudou a porta. Crédito: Gonçalo Ferro.");
    expect(parsed.attention).toBe("Libere a porta 9093 no firewall.");
  });

  it("preserves quotes and hash characters in titles", () => {
    const text = fragment('impact: nothing_changes\nsection: fixed\ntitle: "Alô" deixa de cortar a ligação #12', "Texto. Crédito: Gonçalo Ferro.");
    expect(parseFragment("a.md", text).title).toBe('"Alô" deixa de cortar a ligação #12');
    expect(parseFragment("a.md", fragment('impact: nothing_changes\nsection: fixed\ntitle: "Entre aspas"', "T. Crédito: Gonçalo Ferro.")).title).toBe("Entre aspas");
  });

  it.each([
    ["sem frontmatter", "Só texto.", /the first line/],
    ["frontmatter aberto", "---\nimpact: nothing_changes\n", /the end of the frontmatter/],
    ["impacto que é número", fragment(VALID.replace("new_capability", "minor"), "T. Crédito: Gonçalo Ferro."), /`impact` is `minor`/],
    ["seção ausente", fragment("impact: nothing_changes\ntitle: T", "T. Crédito: Gonçalo Ferro."), /missing `section`/],
    ["título vazio", fragment("impact: nothing_changes\nsection: fixed\ntitle:", "T. Crédito: Gonçalo Ferro."), /missing `title`/],
    ["campo desconhecido", fragment(`${VALID}\nimpacto: nada`, "T. Crédito: Gonçalo Ferro."), /unknown frontmatter/],
    ["corpo vazio", fragment(VALID, ""), /empty body/],
    ["dois parágrafos", fragment(VALID, "Um.\n\nDois. Crédito: Gonçalo Ferro."), /a single paragraph/],
    ["sem crédito", fragment(VALID, "Texto sem autor."), /author credit/],
    ["título no corpo", fragment(VALID, "### Detalhes\nT. Crédito: Gonçalo Ferro."), /heading inside the fragment/],
    ["ação sem instrução", fragment(VALID.replace("new_capability", "operator_action"), "T. Crédito: Gonçalo Ferro."), /requires an `## Action required`/],
    ["instrução sem ação", fragment(VALID, "T. Crédito: Gonçalo Ferro.\n\n## Requer atenção\n\nFaça X."), /Use `operator_action`/],
  ])("recusa %s", (_case, text, message) => {
    expect(() => parseFragment("a.md", text)).toThrow(InvalidFragment);
    expect(() => parseFragment("a.md", text)).toThrow(message);
  });
});
