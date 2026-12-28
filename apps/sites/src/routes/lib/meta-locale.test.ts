import { beforeAll, describe, expect, it } from "vitest";

import type { metaLocale as MetaLocale, notePickedLocale as NotePickedLocale } from "./meta-locale";

type Matches = Parameters<typeof MetaLocale>[0];

function matchesWith(loaders: Record<string, { locale?: string }>): Matches {
  return Object.entries(loaders).map(([id, loaderData]) => ({ id, loaderData })) as unknown as Matches;
}

// The picked language is module state, so the pick test runs last.
describe("metaLocale", () => {
  let metaLocale: typeof MetaLocale;
  let notePickedLocale: typeof NotePickedLocale;

  beforeAll(async () => {
    ({ metaLocale, notePickedLocale } = await import("./meta-locale"));
  }, 60_000);

  it("takes the root loader's language", () => {
    expect(metaLocale(matchesWith({ root: { locale: "fr" } }))).toBe("fr");
  });

  it("falls back to English with no loader data", () => {
    expect(metaLocale(matchesWith({}))).toBe("en");
  });

  it("follows the language this tab picked over the loader's", () => {
    const matches = matchesWith({ root: { locale: "fr" } });
    notePickedLocale("es");
    expect(metaLocale(matches)).toBe("es");
  });
});
