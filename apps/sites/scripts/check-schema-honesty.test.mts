import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scan } from "./check-schema-honesty.mts";

const DATA_FILE = fileURLToPath(new URL("../src/data/lib/fixture.ts", import.meta.url));
const WEB_CORE_FILE = fileURLToPath(new URL("../../../library/web-core/fixture.ts", import.meta.url));

/** Each violation as "<line> <rule>". */
const found = (text: string, file = DATA_FILE): string[] => scan(file, text).map((v) => `${v.line} ${v.rule}`);

describe("fabricated-default", () => {
  const transform = (body: string) => `const A = z.number().nullish().transform((v) => ${body});`;
  const chained = (call: string) => `const A = z.number().nullish()${call};`;

  it("reports the whole call, its line and its file", () => {
    expect(scan(DATA_FILE, `import { z } from "zod";\n\n${transform("v ?? 0")}\n`)).toEqual([
      {
        file: "src/data/lib/fixture.ts",
        line: 3,
        text: "z.number().nullish().transform((v) => v ?? 0)",
        rule: "fabricated-default",
      },
    ]);
  });

  it("flags a transform that returns an invented value for an absent one", () => {
    for (const body of [
      "v ?? []",
      "v || 0",
      "(v ?? {})",
      "v == null ? 0 : v",
      "v != null ? v : 0",
      "v === undefined ? fallback : v",
      "{ return v ?? 0; }",
      "{ if (v) return v; return v ?? []; }",
    ]) {
      expect(found(transform(body)), body).toEqual(["1 fabricated-default"]);
    }
  });

  it("passes a transform that keeps the absence or does not fall back", () => {
    for (const body of [
      "v ?? null",
      "v ?? undefined",
      "(v ?? null)",
      "v == null ? null : v",
      "v && 0",
      "v.trim()",
      "{ return v ?? null; }",
      "{ list.map((i) => { return i ?? 0; }); return v ?? null; }",
    ]) {
      expect(found(transform(body)), body).toEqual([]);
    }
  });

  it("flags .default and .catch with a value, and a .catch callback by what it returns", () => {
    for (const call of [
      ".default(0)",
      ".default([])",
      `.catch("")`,
      ".catch(() => [])",
      ".catch(() => { return {}; })",
      ".catch(function () { return 0; })",
    ]) {
      expect(found(chained(call)), call).toEqual(["1 fabricated-default"]);
    }
    for (const call of [
      ".default(null)",
      ".default(undefined)",
      ".catch(() => null)",
      ".catch(() => {})",
      ".catch((e) => { log(e); })",
      ".catch(() => { return; })",
      ".catch()",
      ".optional()",
      `["default"](0)`,
    ]) {
      expect(found(chained(call)), call).toEqual([]);
    }
  });

  it("reports a chain with two fabrications once, and applies outside src/data too", () => {
    expect(found(chained(".transform((v) => v ?? 0).default(1)"))).toEqual(["1 fabricated-default"]);
    expect(found(transform("v ?? 0"), WEB_CORE_FILE)).toEqual(["1 fabricated-default"]);
  });
});

describe("cast-after-failed-parse", () => {
  const parser = (...body: string[]): string =>
    [
      "function parsePlace(raw: unknown): Place {",
      "  const r = PlaceSchema.safeParse(raw);",
      ...body.map((line) => `  ${line}`),
      "}",
    ].join("\n");

  it("reports the return statement that casts the rejected value", () => {
    const text = parser("if (r.success) return r.data;", "report(r.error);", "return raw as Place;");
    expect(scan(WEB_CORE_FILE, text)).toEqual([
      {
        file: "../../library/web-core/fixture.ts",
        line: 5,
        text: "return raw as Place;",
        rule: "cast-after-failed-parse",
      },
    ]);
  });

  it("finds the failure branch in each spelling of the test", () => {
    const hits: [line: number, ...body: string[]][] = [
      [4, "if (r.success) return r.data;", "return raw as Place;"],
      [3, "if (!r.success) return raw as Place;", "return r.data;"],
      [3, "if (!r.success) return (raw as Place);", "return r.data;"],
      [6, "if (r.success) {", "  return r.data;", "} else {", "  return raw as unknown as Place;", "}"],
      [4, "if (r?.success) return r.data;", "return raw as Place;"],
      [3, "if (!r?.success) return raw as Place;", "return r.data;"],
      [3, "if (r.success === false) return raw as Place;", "return r.data;"],
      [3, "if (false == r.success) return raw as Place;", "return r.data;"],
      [3, "if (r.success !== true) return raw as Place;", "return r.data;"],
      [4, "if ((r.success) != false) return r.data;", "return raw as Place;"],
      [4, "if (r.success === true) { log(); return r.data; }", "return (raw) as Place;"],
      [5, "if (r.success) throw done(r.data);", "report(r.error);", "return raw as Place;"],
    ];
    for (const [line, ...body] of hits) {
      expect(found(parser(...body)), body.join(" ")).toEqual([`${line} cast-after-failed-parse`]);
    }
  });

  it("passes a cast on the success branch and a test that is not about the parse", () => {
    const misses: string[][] = [
      ["if (r.success) return r.data as Place;", "return null;"],
      ["if (!r.success) return null;", "return r.data as Place;"],
      ["if (r?.success) return r.data as Place;", "return null;"],
      ["if (r.success === false) return null;", "return r.data as Place;"],
      ["if (r.success !== false) return r.data as Place;", "return null;"],
      ["if (r.ok) return r.data;", "return raw as Place;"],
      ["if (r.success === expected) return r.data;", "return raw as Place;"],
      ["if (r.success >= false) return raw as Place;", "return r.data;"],
      [`if (r["success"]) return r.data;`, "return raw as Place;"],
      ["if (r.success) log(r.data);", "return raw as Place;"],
      ["if (!r.success) { rows.forEach((row) => { return row as Place; }); return null; }", "return r.data;"],
    ];
    for (const body of misses) expect(found(parser(...body)), body.join(" ")).toEqual([]);
  });

  it("passes a failure branch that returns no value of its own", () => {
    for (const ret of [
      "return null;",
      "return;",
      "return raw;",
      "return null as unknown as Place;",
      "return (null) as Place;",
      "return undefined as unknown as Place;",
      "return [] as const;",
      "return ({ id: raw } as const);",
    ]) {
      expect(found(parser(`if (!r.success) ${ret}`, "return r.data;")), ret).toEqual([]);
    }
    for (const ret of ["return ([] as const) as unknown as Place;", "return ({ id: raw } as const) as Place;"]) {
      expect(found(parser(`if (!r.success) ${ret}`, "return r.data;")), ret).toEqual(["3 cast-after-failed-parse"]);
    }
  });

  it("looks in every kind of function that calls safeParse, and in no other", () => {
    const arrow = [
      "const parse = async (raw: unknown) => {",
      "  const r = await PlaceSchema.safeParseAsync(raw);",
      "  if (!r.success) return raw as Place;",
      "  return r.data;",
      "};",
    ];
    const method = [
      "class Api {",
      "  parse(raw: unknown) {",
      "    const r = PlaceSchema.safeParse(raw);",
      "    if (r.success) return r.data;",
      "    return raw as Place;",
      "  }",
      "}",
    ];
    const noParse = ["function pick(r: Result, raw: unknown) {", "  if (!r.success) return raw as Place;", "  return r.data;", "}"];
    expect(found(arrow.join("\n"))).toEqual(["3 cast-after-failed-parse"]);
    expect(found(method.join("\n"))).toEqual(["5 cast-after-failed-parse"]);
    expect(found(noParse.join("\n"))).toEqual([]);
  });

  it("has no return to find in a static block itself, and scans a function declared inside one", () => {
    const inStaticBlock = (statement: string): string =>
      [
        "function register(raw: unknown) {",
        "  return class {",
        "    static {",
        "      const r = PlaceSchema.safeParse(raw);",
        `      if (!r.success) ${statement}`,
        "    }",
        "  };",
        "}",
      ].join("\n");
    // The parser rejects a return in a static block, so the scan stops instead of passing it.
    expect(() => scan(DATA_FILE, inStaticBlock("return raw as Place;"))).toThrow(/fixture\.ts:5: .*static block/);
    expect(found(inStaticBlock("report(raw as Place);"))).toEqual([]);
    const nested = (ret: string) => `later(() => { const q = PlaceSchema.safeParse(raw); if (!q.success) ${ret} return q.data; });`;
    expect(found(inStaticBlock(nested("return raw as Place;")))).toEqual(["5 cast-after-failed-parse"]);
    expect(found(inStaticBlock(nested("return null;")))).toEqual([]);
  });
});

describe("fabricating-catch", () => {
  const guarded = (...handler: string[]): string =>
    ["export async function load() {", "  try {", "    return await fetchAll();", "  } catch {", ...handler.map((l) => `    ${l}`), "  }", "}"].join(
      "\n",
    );

  it("flags a catch that returns a literal", () => {
    for (const ret of [
      "return [];",
      "return 0;",
      `return "none";`,
      "return `none`;",
      "return {};",
      "return { items: [] };",
      "return [] as Item[];",
      "return ({ items: [] } satisfies Page)!;",
      "return { ok: true, items: [] };",
      "return { status: `ready` };",
      "return { ok, items: [] };",
      `return { get status() { return "failed"; }, items: [] };`,
    ]) {
      expect(found(guarded(ret)), ret).toEqual(["5 fabricating-catch"]);
    }
    expect(scan(DATA_FILE, guarded("log();", "return [];"))[0]).toMatchObject({ line: 6, text: "return [];" });
  });

  it("passes a catch that returns null, nothing, or an object that names the failure", () => {
    for (const ret of [
      "return null;",
      "return;",
      "return undefined;",
      `return "";`,
      "return ``;",
      "return cached;",
      "throw new Error(`failed`);",
      "return { ok: false, status: 502 };",
      "return { success: (false) };",
      "return { items: [], error };",
      `return { items: [], reason: "timeout" };`,
      "return { items: [], get error() { return last; } };",
      `return { status: "unavailable" };`,
      "return { status: `failed` };",
      `return { status: ("error" as const) };`,
      "rows.map(() => { return []; }); return null;",
    ]) {
      expect(found(guarded(ret)), ret).toEqual([]);
    }
  });

  it("is claimed over src/data only", () => {
    expect(found(guarded("return [];"), WEB_CORE_FILE)).toEqual([]);
  });
});
