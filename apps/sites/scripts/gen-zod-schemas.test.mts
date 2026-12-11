import { describe, expect, it } from "vitest";
import { GeneratorError, aliasesInFile, emitAliases } from "./gen-zod-schemas.mts";
import { ParseError } from "./syntax-tree.mts";

const aliasesOf = (text: string) => aliasesInFile("fixture.ts", text, "fixture/fixture.ts", "fixture");
const emit = (text: string) => emitAliases(aliasesOf(text), (a) => `@catalyst-api/fixture/${a.fileBase}`, "library/catalyst-api/fixture");

/** The schema expression generated for one type. */
function zod(type: string): string {
  const out = emit(`export type T = ${type};`)!;
  const start = out.indexOf("export const TSchema = ") + "export const TSchema = ".length;
  return out.slice(start, out.indexOf(";\n\ntype AssignableTo"));
}

describe("aliasesInFile", () => {
  it("takes every top-level type alias, exported or not, and nothing else", () => {
    const text = [
      "export type A = string;",
      "type B = number;",
      "export interface C { a: string }",
      "export const d = 1;",
      "export { A as E };",
      "export default B;",
      "namespace N { export type Inner = string; }",
    ].join("\n");
    expect(aliasesOf(text).map((a) => a.name)).toEqual(["A", "B"]);
  });

  it("stops on a file that does not parse", () => {
    expect(() => aliasesOf("export type A = string;\nexport type = ;\n")).toThrow(ParseError);
    expect(() => aliasesOf("export type A = string;\nexport type = ;\n")).toThrow(/^fixture\.ts:2: /);
  });
});

describe("emitAliases", () => {
  it("writes one module: imports, schemas, and an assertion per alias", () => {
    expect(emit("export type Point = { x: number, y: number };")).toBe(
      [
        "// GENERATED from library/catalyst-api/fixture by sites/scripts/gen-zod-schemas.mts. Do not edit.",
        `import { z } from "zod";`,
        "",
        `import type { Point } from "@catalyst-api/fixture/fixture";`,
        "",
        "export const PointSchema = z.object({",
        "  x: z.number(),",
        "  y: z.number(),",
        "});",
        "",
        "type AssignableTo<Sub, Sup> = Sub extends Sup ? true : false;",
        "type Mutual<A, B> = AssignableTo<A, B> extends true ? AssignableTo<B, A> : false;",
        "type Assert<T extends true> = T;",
        "",
        "export type _AssertPoint = Assert<Mutual<Point, z.infer<typeof PointSchema>>>;",
        "",
      ].join("\n"),
    );
    expect(emit("export const notAnAlias = 1;")).toBeNull();
  });

  it("maps keywords, literals, arrays, tuples and records", () => {
    const cases: [type: string, schema: string][] = [
      ["string", "z.string()"],
      ["number", "z.number()"],
      ["boolean", "z.boolean()"],
      ["bigint", "z.coerce.bigint()"],
      ["unknown", "z.unknown()"],
      ["never", "z.never()"],
      ["null", "z.null()"],
      ["(null)", "z.null()"],
      ["((string))", "z.string()"],
      ["true", "z.literal(true)"],
      [`"a"`, `z.literal("a")`],
      [`'it"s'`, `z.literal("it\\"s")`],
      ["7", "z.literal(7)"],
      ["string[]", "z.array(z.string())"],
      ["Array<number>", "z.array(z.number())"],
      ["[string, number]", "z.tuple([z.string(), z.number()])"],
      ["Record<string, number>", "z.record(z.string(), z.number())"],
      ["{ [key in string]: number }", "z.record(z.string(), z.number())"],
      ["{ [key in string]?: number }", "z.partialRecord(z.string(), z.number())"],
      ["{}", "z.object({})"],
    ];
    for (const [type, schema] of cases) expect(zod(type), type).toBe(schema);
  });

  it("maps unions: null makes it nullable, string literals make an enum", () => {
    const cases: [type: string, schema: string][] = [
      ["string | null", "z.string().nullable()"],
      ["null | string", "z.string().nullable()"],
      [`"a" | "b"`, `z.enum(["a", "b"])`],
      [`"a" | "b" | null`, `z.enum(["a", "b"]).nullable()`],
      [`"a" | null`, `z.literal("a").nullable()`],
      [`"a" | 1`, `z.union([z.literal("a"), z.literal(1)])`],
      ["string | number | null", "z.union([z.string(), z.number()]).nullable()"],
      ["(string | null)[]", "z.array(z.string().nullable())"],
      ["Array<(null) | string>", "z.array(z.union([z.null(), z.string()]))"],
    ];
    for (const [type, schema] of cases) expect(zod(type), type).toBe(schema);
  });

  it("writes an object with its keys: bare when an identifier, quoted when not", () => {
    expect(zod(`{ id: string, "content-type"?: string, "plain": number, nested: { 'a b': boolean | null } }`)).toBe(
      [
        "z.object({",
        "  id: z.string(),",
        `  "content-type": z.string().optional(),`,
        "  plain: z.number(),",
        "  nested: z.object({",
        `    "a b": z.boolean().nullable(),`,
        "  }),",
        "})",
      ].join("\n"),
    );
    expect(zod("{ a: string } & Record<string, unknown>")).toBe("z.object({\n  a: z.string(),\n}).passthrough()");
  });

  it("orders a schema after the schemas it uses and turns a type parameter into an argument", () => {
    const out = emit(
      [
        "export type Places = Page<Place>;",
        "export type Page<T> = { items: Array<T>, next: string | null };",
        "type Place = { id: string };",
      ].join("\n"),
    )!;
    expect(out).toContain(
      "export const PageSchema = <T extends z.ZodType>(t: T) =>\n  z.object({\n    items: z.array(t),\n    next: z.string().nullable(),\n  });",
    );
    expect(out).toContain("export const PlacesSchema = PageSchema(PlaceSchema);");
    expect(out).toContain(`import type { Page, Place, Places } from "@catalyst-api/fixture/fixture";`);
    expect(out).toContain(
      "export type _AssertPage = Assert<Mutual<Page<unknown>, z.infer<ReturnType<typeof PageSchema<z.ZodUnknown>>>>>;",
    );
    const at = (name: string) => out.indexOf(`export const ${name}Schema`);
    expect(at("Page")).toBeLessThan(at("Places"));
    expect(at("Place")).toBeLessThan(at("Places"));
  });

  it("stops on a type it has no schema for", () => {
    const cases: [type: string, message: RegExp][] = [
      ["Missing", /unknown type reference "Missing" in fixture\/fixture\.ts/],
      ["ns.Thing", /unsupported qualified reference/],
      ["Record<number, string>", /unsupported Record key/],
      ["{ [K in Keys]: number }", /unsupported mapped type/],
      ["{ a: string } & { b: string }", /unsupported intersection/],
      ["{ 1: string }", /unsupported member name/],
      ["{ [key]: string }", /unsupported member name/],
      ["{ run(): void }", /unsupported member in/],
      ["{ [index: string]: number }", /unsupported member in/],
      ["-1", /unsupported literal/],
      ["1n", /unsupported literal/],
      ["`a${string}`", /unsupported type node TSTemplateLiteralType/],
      ["undefined", /unsupported type node TSUndefinedKeyword/],
      ["() => void", /unsupported type node TSFunctionType/],
    ];
    for (const [type, message] of cases) {
      expect(() => zod(type), type).toThrow(GeneratorError);
      expect(() => zod(type), type).toThrow(message);
    }
    expect(() => emit("type A = { b: B };\ntype B = { a: A };")).toThrow(/schema dependency cycle: A -> B -> A/);
  });
});
