import { describe, expect, it } from "vitest";

import { handle, meta } from "./create.collections._index";

const titleFor = (locale: string) =>
  meta({ matches: [{ id: "root", loaderData: { locale } }] } as unknown as Parameters<typeof meta>[0])[0];

describe("the head of a creators page", () => {
  it("should keep the English title", () => {
    expect(titleFor("en")).toEqual({ title: "Collections \u2014 Creator Hub | Decentraland" });
  });

  it("should be in the language of the site", () => {
    expect(titleFor("es")).toEqual({ title: "Colecciones \u2014 Creator Hub | Decentraland" });
  });

  it("should mark the page as localized, for the document's lang", () => {
    expect(handle.sitesLocalized).toBe(true);
  });
});
