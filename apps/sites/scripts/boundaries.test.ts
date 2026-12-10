import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Node } from "oxc-parser";
import { codeWithoutComments, forEachChild, parseSource, stringValue } from "./syntax-tree.mts";

const SITES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(SITES, "src");

// src/boundaries.json: layer -> the layers it may import through "@/<layer>/".
type Layer = { name: string; absRoot: string; mayImport: string[] };

const rules = JSON.parse(fs.readFileSync(path.join(SRC, "boundaries.json"), "utf8")) as Record<
  string,
  string[]
>;
const layers: Layer[] = Object.entries(rules).map(([name, mayImport]) => ({
  name,
  absRoot: path.join(SRC, name),
  mayImport,
}));
const byName = new Map(layers.map((l) => [l.name, l]));

const SOURCE_EXT = new Set([".ts", ".tsx", ".mts", ".mjs", ".js", ".jsx"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (SOURCE_EXT.has(path.extname(e.name))) out.push(p);
  }
  return out;
}

const SPEC_RE =
  /(?:^|[\s;}(])(?:import|export)\s+(?:type\s+)?(?:[\w*{},\s]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

function specifiers(src: string): string[] {
  const out: string[] = [];
  SPEC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SPEC_RE.exec(src))) {
    const s = m[1] ?? m[2];
    if (s) out.push(s);
  }
  return out;
}

function aliasTarget(spec: string): string | undefined {
  const m = /^@\/([^/]+)(?:\/|$)/.exec(spec);
  return m ? m[1] : undefined;
}

const owner = (abs: string) => layers.find((l) => abs.startsWith(l.absRoot + path.sep));
const rel = (abs: string) => path.relative(SITES, abs);

const WAIVED = new Set([
  "src/data/lib/auth/pair-store.test.ts -> @/routes/routes/internal.pair",
]);

function importViolations(): { key: string; message: string }[] {
  const out: { key: string; message: string }[] = [];
  for (const l of layers) {
    const allowed = new Set(l.mayImport);
    for (const file of walk(l.absRoot)) {
      for (const spec of specifiers(fs.readFileSync(file, "utf8"))) {
        const target = aliasTarget(spec);
        if (!target) continue;
        if (!byName.has(target)) {
          out.push({
            key: `${rel(file)} -> UNKNOWN ${spec}`,
            message: `${rel(file)}: "${spec}" names no layer in src/boundaries.json`,
          });
          continue;
        }
        if (target === l.name) {
          out.push({
            key: `${rel(file)} -> SELF ${spec}`,
            message: `${rel(file)}: uses @/${target} to import its own layer (use a relative path)`,
          });
          continue;
        }
        if (!allowed.has(target)) {
          out.push({
            key: `${rel(file)} -> ${spec}`,
            message: `${rel(file)}: ${l.name} may not import ${target} \u{2014} "${spec}"`,
          });
        }
      }
    }
  }
  return out;
}

// A layer's directory as code names it: path segments side by side (`"src", "data"`) or one slashed path.
const roots = layers.map((l) => {
  const segs = path.relative(SITES, l.absRoot).split(path.sep);
  return {
    layer: l,
    segs,
    slash: new RegExp(`(?:^|[^A-Za-z0-9_./-])${segs.join("/")}(?:/|["'\`\\s)]|$)`),
  };
});

/**
 * The items a node lists side by side, where path segments are written: the arguments of a call or a `new`, the
 * elements of an array, a sequence, and their two forms in types, the elements of a tuple type and type arguments.
 *
 * Left out on purpose:
 * - a pair written inside the text of a string or a template (`'join("src", "data")'`): that text is another
 *   program's source, and a path this file reads from there is found by its slashed form;
 * - items that are not side by side as values: the members of a union, named tuple members, the values of an
 *   object or an enum, and a segment in parentheses or under a cast.
 */
function listedItems(node: Node): readonly (Node | null)[] {
  if (node.type === "CallExpression" || node.type === "NewExpression") return node.arguments;
  if (node.type === "ArrayExpression") return node.elements;
  if (node.type === "SequenceExpression") return node.expressions;
  if (node.type === "TSTupleType") return node.elementTypes;
  if (node.type === "TSTypeParameterInstantiation") return node.params;
  return [];
}

/** The string an item stands for: a string literal, a template with no substitution, or the type of one. */
function segmentValue(item: Node | null): string | null {
  if (!item) return null;
  return stringValue(item.type === "TSLiteralType" ? item.literal : item);
}

/**
 * The layers whose directory a file's code names. Segments are compared by value, so the quotes do not matter
 * and a template with no substitution counts as a string. Comments are not code: source attribution comments
 * can mention paths from other repositories.
 */
function namedLayerRoots(file: string, src: string): string[] {
  const { program, comments } = parseSource(file, src);
  const code = codeWithoutComments(src, comments);
  const runs = new Set<string>();
  const visit = (node: Node): void => {
    const values = listedItems(node).map(segmentValue);
    for (const r of roots) {
      for (let i = 0; i + r.segs.length <= values.length; i++) {
        if (r.segs.every((seg, k) => values[i + k] === seg)) runs.add(r.layer.name);
      }
    }
    forEachChild(node, visit);
  };
  visit(program);
  return roots.filter((r) => runs.has(r.layer.name) || r.slash.test(code)).map((r) => r.layer.name);
}

describe("layer boundaries", () => {
  it("every layer directory exists and the rules form the intended layering", () => {
    expect(rules).toEqual({
      core: [],
      data: ["core"],
      features: ["core", "data"],
      pages: ["core", "data", "features"],
      routes: ["core", "data", "features", "pages"],
    });
    for (const l of layers) {
      expect(fs.existsSync(l.absRoot), `src/${l.name} exists`).toBe(true);
      for (const dep of l.mayImport) {
        expect(byName.has(dep), `${l.name} mayImport ${dep} names a real layer`).toBe(true);
      }
    }
  });

  it("no layer imports a layer it may not depend on", () => {
    const violations = importViolations();
    expect(violations.filter((v) => !WAIVED.has(v.key)).map((v) => v.message)).toEqual([]);
  });

  it("every waived upward import still exists (the waiver list only shrinks)", () => {
    const live = new Set(importViolations().map((v) => v.key));
    const stale = [...WAIVED].filter((k) => !live.has(k));
    expect(stale, "delete these from WAIVED \u{2014} the import they excused is gone").toEqual([]);
  });

  it("no relative import escapes its own layer", () => {
    const violations: string[] = [];
    for (const l of layers) {
      for (const file of walk(l.absRoot)) {
        for (const spec of specifiers(fs.readFileSync(file, "utf8"))) {
          if (!spec.startsWith(".")) continue;
          const abs = path.resolve(path.dirname(file), spec);
          if (abs.startsWith(l.absRoot + path.sep)) continue;
          if (!abs.startsWith(SRC + path.sep)) continue;
          const target = owner(abs);
          violations.push(
            `${rel(file)}: relative import "${spec}" escapes ${l.name} into ${target?.name ?? "another layer"} \u{2014} use its alias`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  // Parses every source file; on CI runners this passes the 5 s default.
  it("cross-layer filesystem coupling stays within the pinned inventory", () => {
    const found: string[] = [];
    for (const l of layers) {
      const allowed = new Set(l.mayImport);
      for (const file of walk(l.absRoot)) {
        for (const name of namedLayerRoots(file, fs.readFileSync(file, "utf8"))) {
          if (name === l.name || allowed.has(name)) continue;
          found.push(`${rel(file)} -> ${name}`);
        }
      }
    }
    expect(found.sort()).toEqual([]);
  }, 30_000);

  it("finds a layer directory named in code, however the segments are quoted", () => {
    const named = (code: string) => namedLayerRoots("fixture.ts", code);
    expect(named(`path.join(root, "src", "data");`)).toEqual(["data"]);
    expect(named(`path.join(root, 'src', 'data');`)).toEqual(["data"]);
    expect(named("path.join(root, `src`, `data`);")).toEqual(["data"]);
    expect(named(`const parts = [ 'src' , "features", name ];`)).toEqual(["features"]);
    expect(named(`new URL("src/pages/index.tsx", base); read('src/routes');`)).toEqual(["pages", "routes"]);
  });

  it("finds a layer directory named by a tuple type or by type arguments", () => {
    const named = (code: string) => namedLayerRoots("fixture.ts", code);
    expect(named(`type Root = [string, "src", 'data'];`)).toEqual(["data"]);
    expect(named("const parts: readonly [`src`, `features`] = pair;")).toEqual(["features"]);
    expect(named(`type Root = Join<"src", "pages">;`)).toEqual(["pages"]);
    expect(named(`const root = join<'src', 'routes'>(); new Root<"src", "core">();`)).toEqual(["core", "routes"]);
  });

  it("does not take a union, named tuple members, an object type or the text of a string for a layer directory", () => {
    const named = (code: string) => namedLayerRoots("fixture.ts", code);
    expect(named(`type A = "src" | "data"; type B = [a: "src", b: "data"]; type C = { a: "src", b: "data" };`)).toEqual([]);
    expect(named(`type D = [("src"), "data"]; type E = Join<"src", string, "data">;`)).toEqual([]);
    expect(named(`const text = 'join("src", "data")'; const more = \`[\${a}, "src", "data"]\`;`)).toEqual([]);
  });

  it("does not take a comment, a split pair or a substituted template for a layer directory", () => {
    const named = (code: string) => namedLayerRoots("fixture.ts", code);
    expect(named(`// path.join(root, "src", "data")\n/* 'src/core/x' */ export {};`)).toEqual([]);
    expect(named(`path.join("src", name, "data"); f("src"); g("data");`)).toEqual([]);
    expect(named("path.join(`src`, `${layer}data`); const text = 'a // b'; read('my-src/data');")).toEqual([]);
  });

  it("only the routes layer holds SSR entry points and route modules", () => {
    const routes = byName.get("routes")!;
    for (const entry of ["root.tsx", "entry.client.tsx", "entry.server.tsx", "routes.ts"]) {
      expect(fs.existsSync(path.join(routes.absRoot, entry)), `routes layer owns ${entry}`).toBe(true);
    }
    for (const l of layers) {
      if (l.name === routes.name) continue;
      for (const file of walk(l.absRoot)) {
        expect(
          /\/\+types\//.test(fs.readFileSync(file, "utf8")),
          `${rel(file)} uses react-router route typegen outside the routes layer`,
        ).toBe(false);
      }
    }
  });
});
