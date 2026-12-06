/** Read and validate the text-only dataset manifest at `conjunto/<idioma>.json`. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CASOS = ["nomes", "empresas", "numeros", "lugares", "geral", "sotaque", "ruido"] as const;
export type Caso = (typeof CASOS)[number];

export interface Frase {
  id: string;
  texto: string;
  casos: Caso[];
  /** Compare exactly, including accents, cedillas, and case. */
  termos: string[];
  /** Compare after normalization. */
  numeros: string[];
}

export interface Conjunto {
  versao: number;
  idioma: string;
  frases: Frase[];
}

export function conferirConjunto(dado: unknown): Conjunto {
  const c = dado as Partial<Conjunto> | null;
  if (!c || typeof c.idioma !== "string" || typeof c.versao !== "number" || !Array.isArray(c.frases)) throw new Error("the manifest requires idioma, versao and frases");
  const ids = new Set<string>();
  for (const f of c.frases) {
    if (typeof f.id !== "string" || typeof f.texto !== "string" || f.texto.trim() === "") throw new Error(`utterance needs an id and texto: ${JSON.stringify(f)}`);
    if (ids.has(f.id)) throw new Error(`duplicate ID: ${f.id}`);
    ids.add(f.id);
    if (!Array.isArray(f.casos) || f.casos.length === 0 || f.casos.some((k) => !(CASOS as readonly string[]).includes(k))) throw new Error(`${f.id}: invalid casos`);
    if (!Array.isArray(f.termos) || !Array.isArray(f.numeros)) throw new Error(`${f.id}: termos and numeros must be arrays`);
    for (const t of f.termos) if (!f.texto.includes(t)) throw new Error(`${f.id}: the term "${t}" is absent from the utterance`);
  }
  return c as Conjunto;
}

export function carregarConjunto(idioma = "pt-br"): Conjunto {
  return conferirConjunto(JSON.parse(readFileSync(fileURLToPath(new URL(`./conjunto/${idioma}.json`, import.meta.url)), "utf8")));
}

/**
 * For the vocabulary-enabled measurement, give the service every term in the dataset as an agent
 * would register it.
 */
export function vocabularioDoConjunto(conjunto: Conjunto): string[] {
  return [...new Set(conjunto.frases.flatMap((f) => f.termos))];
}
