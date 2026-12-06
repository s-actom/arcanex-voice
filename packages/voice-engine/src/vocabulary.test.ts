import { describe, expect, it } from "vitest";
import { echoesTranscriptionPrompt, transcriptionPromptOf, transcriptWords } from "./vocabulary";

/** A 40-term vocabulary from the reported call’s agent, including multiword terms, accents, and "Dra.". */
const VOCABULARY = [
  "Helena",
  "Clínica Aurélia",
  "botox",
  "Dra. Camila Duarte",
  "preenchimento labial",
  "bioestimulador",
  "harmonização facial",
  "Ultraformer",
  "Morpheus8",
  "peeling químico",
  "skinbooster",
  "fios de PDO",
  "rinomodelação",
  "bichectomia",
  "Dr. Ricardo Paiva",
  "toxina botulínica",
  "ácido hialurônico",
  "Sculptra",
  "Radiesse",
  "laser CO2",
  "microagulhamento",
  "criolipólise",
  "lipo de papada",
  "Unidade Jardins",
  "Unidade Moema",
  "avaliação gratuita",
  "Pix",
  "cartão em 10 vezes",
  "retorno em 15 dias",
  "Dra. Fernanda Lôbo",
  "limpeza de pele",
  "drenagem linfática",
  "depilação a laser",
  "Lavieen",
  "Fotona",
  "mesoterapia",
  "intradermoterapia",
  "carboxiterapia",
  "pacote noiva",
  "Aurélia Club",
];

describe("OpenAI transcription prompt", () => {
  it("keeps the existing text byte for byte", () => {
    expect(transcriptionPromptOf(["Dra. Lívia", "Clínica Sorriso"])).toBe("Names and terms that may appear: Dra. Lívia, Clínica Sorriso.");
  });

  it.each([["ausente", undefined], ["vazio", []]])("vocabulary %s omits the prompt", (_, vocabulary) => {
    expect(transcriptionPromptOf(vocabulary)).toBeUndefined();
  });
});

describe("prompt echo in transcription (DESA-588)", () => {
  const list = (terms: readonly string[]) => terms.join(", ");

  it.each([
    ["o eco inteiro, sem o começo do prompt", list(VOCABULARY), VOCABULARY],
    ["o eco com o começo do prompt", transcriptionPromptOf(VOCABULARY)!, VOCABULARY],
    ["o eco dos 10 primeiros termos", list(VOCABULARY.slice(0, 10)), VOCABULARY],
    ["o eco do meio da lista", list(VOCABULARY.slice(15, 25)), VOCABULARY],
    ["o eco com uma variação (\"Doutora\" no lugar de \"Dra.\")", list(VOCABULARY).replace("Dra. Camila", "Doutora Camila"), VOCABULARY],
    ["o eco sem pontuação e em maiúsculas", list(VOCABULARY.slice(0, 12)).replace(/[.,]/g, "").toUpperCase(), VOCABULARY],
    ["o eco sem acento", list(VOCABULARY.slice(0, 8)).normalize("NFKD").replace(/\p{M}/gu, ""), VOCABULARY],
    ["o eco que repete um termo em seguida", list([...VOCABULARY.slice(0, 3), "botox", ...VOCABULARY.slice(3, 8)]), VOCABULARY],
    ["vocabulário de 1 termo, ecoado com o começo do prompt", "Names and terms that may appear: Botox.", ["Botox"]],
    ["um eco curto, sem o começo do prompt, com 3 termos na ordem e 1 palavra de sobra (a sobra mínima é 1)", "Helena, Clínica Aurélia, botox, né", VOCABULARY],
    ["um termo que é começo de outro: casa o mais longo", "Helena, Aurélia Club, botox, Clínica Jardins", ["Helena", "Aurélia", "Aurélia Club", "botox", "Clínica", "Clínica Jardins"]],
  ])("detects echo: %s", (_, text, vocabulary) => {
    expect(echoesTranscriptionPrompt(text, vocabulary)).toBe(true);
  });

  it.each([
    ["um termo só", "Botox.", VOCABULARY],
    ["dois termos", "Helena, botox?", VOCABULARY],
    ["termos no meio de uma frase", "Quero marcar botox com a Dra. Camila Duarte", VOCABULARY],
    ["três termos fora da ordem da lista", "Botox, Helena, Clínica Aurélia", VOCABULARY],
    ["o mesmo termo três vezes (3 termos, mas não 3 distintos)", "Helena, Helena, Helena", VOCABULARY],
    ["eco com sobra entre 10 % e 20 % (16 palavras de termos e 3 de sobra)", `${list(VOCABULARY.slice(0, 10))}, ok tá bom`, VOCABULARY],
    ["eco seguido de fala real, com mais de 10 % de sobra", `${list(VOCABULARY.slice(0, 5))}. Oi, eu queria marcar uma consulta amanhã`, VOCABULARY],
    ["vocabulário vazio", list(VOCABULARY), []],
    ["sem vocabulário", list(VOCABULARY), undefined],
    ["texto vazio", "", VOCABULARY],
    ["texto sem palavras", " ... ?! ", VOCABULARY],
    ["só o começo do prompt", "Names and terms that may appear.", VOCABULARY],
    ["termo dentro de outra palavra (\"botoxina\" não casa \"botox\")", "Names and terms that may appear: botoxina.", ["botox"]],
  ])("is not an echo: %s", (_, text, vocabulary) => {
    expect(echoesTranscriptionPrompt(text, vocabulary)).toBe(false);
  });

  it("lowercases words, removes accents, and splits on anything other than a letter or digit", () => {
    expect(transcriptWords("  Dra. Lívia, laser CO2 — Ácido!  ")).toEqual(["dra", "livia", "laser", "co2", "acido"]);
    expect(transcriptWords(" ... ")).toEqual([]);
  });
});
