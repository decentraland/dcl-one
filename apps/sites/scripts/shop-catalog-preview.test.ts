import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { mannequin } from "../src/data/lib/shop/org-mannequin";

it("exempts only the exact Sites preview outfit from the Catalyst collection check", () => {
  // Compare both outfits with the private policy's literal allowlist. Never
  // derive permissions at runtime from the client or its outfit selections.
  const outfits = [mannequin("male"), mannequin("female")];
  const pointers = outfits.flatMap(({ body, wearables }) => [body, ...wearables]).map((urn) => urn.toLowerCase());
  const policy = readFileSync(
    new URL("../../../services/catalyst/shop/src/market/catalog_preview.rs", import.meta.url), "utf8",
  );
  const matcher = policy.match(/fn mannequin\(pointer: &str\) -> bool \{([^}]+)\}/)?.[1] ?? "";
  const [prefix, ...names] = [...matcher.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  expect(names.map((name) => prefix + name).sort()).toEqual(pointers.sort());
});
