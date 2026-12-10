import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedShapes, scan } from "./check-schema-dupes.mts";

const GENERATED_FILE = fileURLToPath(new URL("../src/data/lib/catalyst/generated-schemas/fixture.ts", import.meta.url));
const HAND_FILE = fileURLToPath(new URL("../src/data/lib/hand.ts", import.meta.url));

const fields = (names: string[]): string => names.map((n) => `${n}: z.string()`).join(", ");

const GENERATED = [
  `import { z } from "zod";`,
  "export const PlaceSchema = z.object({",
  "  id: z.string(),",
  `  "title": z.string(),`,
  "  'owner': z.string(),",
  "  positions: z.array(z.object({ x: z.number(), y: z.number(), z: z.number(), w: z.number() })),",
  "});",
  `const LocalSchema = z.looseObject({ ${fields(["l1", "l2", "l3"])} });`,
  `export const StrictSchema = z.strictObject({ ${fields(["a", "b", "c"])} });`,
  "export const PointSchema = z.object({ x: z.number(), y: z.number() });",
  `export const SpreadSchema = z.object({ ...PlaceSchema.shape, ${fields(["e1", "e2", "e3"])} });`,
  `export const ComputedSchema = z.object({ [key]: z.string(), ${fields(["k1", "k2", "k3"])} });`,
  `export const NumericSchema = z.object({ 1: z.string(), ${fields(["n1", "n2", "n3"])} });`,
  `export const OtherSchema = other.object({ ${fields(["m", "n", "o"])} });`,
  `export const IndexedSchema = z["object"]({ ${fields(["p", "q", "r"])} });`,
  `export const RecordSchema = z.record(z.string(), z.string());`,
  `export function build() { return z.object({ ${fields(["s", "t", "u"])} }); }`,
].join("\n");

const index = generatedShapes(GENERATED_FILE, GENERATED);

describe("generatedShapes", () => {
  it("indexes each z.object of a top-level constant by its property names, with its export", () => {
    expect(index.map((s) => [s.exportName, [...s.props].join(" ")])).toEqual([
      ["PlaceSchema", "id title owner positions"],
      ["PlaceSchema", "x y z w"],
      ["LocalSchema", "l1 l2 l3"],
      ["StrictSchema", "a b c"],
    ]);
    expect(index[0]!.file).toBe("src/data/lib/catalyst/generated-schemas/fixture.ts");
  });
});

describe("scan", () => {
  const dupes = (text: string, shapes = index) =>
    scan(HAND_FILE, text, shapes).map((d) => `${d.line} ${d.match.exportName} ${d.props} ${Math.round(d.overlap * 100)}`);

  it("reports a hand-written copy with its file, line and the generated shape it matches", () => {
    const text = `import { z } from "zod";\n\nconst Copy = z.object({ ${fields(["id", "title", "owner", "positions"])} });\n`;
    expect(scan(HAND_FILE, text, index)).toEqual([
      { file: "src/data/lib/hand.ts", line: 3, props: 4, match: index[0], overlap: 1 },
    ]);
  });

  it("reads string-literal keys as names, in any z object constructor, at any depth", () => {
    expect(dupes(`const A = z.object({ "id": z.string(), 'title': z.string(), owner: z.string(), positions: z.any() });`)).toEqual([
      "1 PlaceSchema 4 100",
    ]);
    expect(dupes(`const A = z.strictObject({ ${fields(["l1", "l2", "l3"])} });`)).toEqual(["1 LocalSchema 3 100"]);
    expect(dupes(`const A = z.looseObject({ ${fields(["a", "b", "c"])} });`)).toEqual(["1 StrictSchema 3 100"]);
    expect(dupes(`const A = z.array(\n  z.object({ ${fields(["x", "y", "z", "w"])} }),\n);`)).toEqual(["2 PlaceSchema 4 100"]);
    expect(dupes(`function f() {\n  return call(z.object({ ${fields(["a", "b", "c"])} }));\n}`)).toEqual(["2 StrictSchema 3 100"]);
  });

  it("draws the line at nine shared names in ten", () => {
    const letters = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    const wide = generatedShapes(GENERATED_FILE, `export const WideSchema = z.object({ ${fields(letters)} });`);
    const copy = (names: string[]) => dupes(`const A = z.object({ ${fields(names)} });`, wide);
    expect(copy(letters.slice(0, 9))).toEqual(["1 WideSchema 9 90"]);
    expect(copy(letters.slice(0, 8))).toEqual([]);
    expect(copy([...letters, "k"])).toEqual(["1 WideSchema 11 91"]);
    expect(copy([...letters, "k", "l"])).toEqual([]);
  });

  it("passes a different shape, an object that is not z's, and a shape it cannot know", () => {
    for (const text of [
      `const A = z.object({ ${fields(["id", "title", "other1", "other2"])} });`,
      `const A = other.object({ ${fields(["a", "b", "c"])} });`,
      `const A = z["object"]({ ${fields(["a", "b", "c"])} });`,
      `const A = z.object({ ...Base.shape, ${fields(["a", "b", "c"])} });`,
      `const A = z.object({ [key]: z.string(), ${fields(["a", "b", "c"])} });`,
      `const A = z.object(shape);`,
      `const A = z.record(z.string(), z.object({ x: z.number(), y: z.number() }));`,
      `const A = { ${fields(["a", "b", "c"])} };`,
    ]) {
      expect(dupes(text), text).toEqual([]);
    }
  });

  it("skips a machine-written file and a file that never mentions z", () => {
    const copy = `const A = z.object({ ${fields(["a", "b", "c"])} });`;
    expect(dupes(copy)).toEqual(["1 StrictSchema 3 100"]);
    expect(dupes(`// GENERATED by a script. Do not edit.\n${copy}`)).toEqual([]);
    expect(dupes(copy.replaceAll("z.", "zod."))).toEqual([]);
  });
});
