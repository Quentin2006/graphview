/** A deterministic catalog state consumed by GET /api/models. */
export type CatalogModel = {
  provider: string;
  providerName: string;
  id: string;
  name: string;
  input: ("text" | "image")[];
  contextWindow?: number;
  maxOutputTokens?: number;
};

export type CatalogState = "initial" | "added-text" | "added-vision" | "unchanged" | "partial-failure";

const model = (provider: string, providerName: string, id: string, name: string, input: CatalogModel["input"]): CatalogModel => ({
  provider, providerName, id, name, input, contextWindow: 128_000, maxOutputTokens: 8_192,
});

const initial: CatalogModel[] = [
  model("fixture", "Fixture Provider", "text-small", "Fixture Text Small", ["text"]),
  model("fixture", "Fixture Provider", "text-pro", "Fixture Text Pro", ["text"]),
];
const additions: Record<Exclude<CatalogState, "initial" | "unchanged" | "partial-failure">, CatalogModel> = {
  "added-text": model("fixture", "Fixture Provider", "text-new", "Fixture Text New", ["text"]),
  "added-vision": model("fixture", "Fixture Provider", "vision-new", "Fixture Vision New", ["text", "image"]),
};

/** Return fresh objects, so tests may safely modify their expected fixture. */
export function catalogFor(state: CatalogState): CatalogModel[] {
  const rows = initial.map((entry) => ({ ...entry, input: [...entry.input] as CatalogModel["input"] }));
  if (state === "added-text" || state === "added-vision") rows.push({ ...additions[state], input: [...additions[state].input] });
  return rows;
}

export const fixtureOptions = (state: CatalogState) => catalogFor(state).map((row) => ({
  ref: `${row.provider}/${row.id}`, provider: row.provider, providerName: row.providerName,
  id: row.id, name: row.name, images: row.input.includes("image"), contextWindow: row.contextWindow,
}));
