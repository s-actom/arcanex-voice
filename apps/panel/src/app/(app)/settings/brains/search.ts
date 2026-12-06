/** Search like the reference `ModelPicker`, ignoring accents and case. "Gêmeos" finds "gemeos", and "GPT" finds "gpt". */
export const searchable = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Models whose names or IDs contain the query regardless of accents or case. An empty query returns all models. */
export function matchModels<T extends { id: string; label: string }>(models: readonly T[], query: string): T[] {
  const needle = searchable(query.trim());
  return needle ? models.filter((model) => searchable(`${model.label} ${model.id}`).includes(needle)) : [...models];
}
