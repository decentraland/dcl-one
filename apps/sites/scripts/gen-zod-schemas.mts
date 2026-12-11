import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TSTupleElement, TSType, TSTypeAliasDeclaration, TSTypeLiteral, TSTypeReference } from "oxc-parser";
import { runAsCommand } from "./run-as-command.mts";
import { ParseError, declarationOf, parseProgram, propertyName, textOf } from "./syntax-tree.mts";

const SITES = fileURLToPath(new URL("..", import.meta.url));
const SRC_ROOT = join(SITES, "..", "..", "library", "catalyst-api");
const OUT_ROOT = join(SITES, "src", "data", "lib", "catalyst", "generated-schemas");
const SKIP_DIRS = new Set(["openapi"]);
// Only crates whose schemas have importers outside generated-schemas/ are
// emitted; add a crate here when its first external import appears.
const EMIT_CRATES = new Set([
  "builder",
  "camera-reel",
  "comms",
  "communities",
  "credits",
  "economy",
  "events",
  "map",
  "market",
  "notifications",
  "places",
  "presence",
  "worlds",
]);
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export type Alias = {
  name: string;
  decl: TSTypeAliasDeclaration;
  text: string;
  fileBase: string;
  rel: string;
  params: Map<string, string>;
  deps: Set<string>;
  body: string;
};

type Ctx = {
  rel: string;
  text: string;
  params: Map<string, string>;
  deps: Set<string>;
  known: Set<string>;
};

/** What stops the generator: a type it has no schema for, or a dependency cycle. */
export class GeneratorError extends Error {}

function fail(msg: string): never {
  console.error(`gen-zod-schemas: ${msg}`);
  process.exit(1);
}

function reject(msg: string): never {
  throw new GeneratorError(msg);
}

function crateDirs(): string[] {
  return readdirSync(SRC_ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && EMIT_CRATES.has(e.name))
    .map((e) => e.name)
    .sort();
}

// The type aliases in one ts-rs file's text; aliasesIn walks a crate directory with it.
export function aliasesInFile(file: string, text: string, rel: string, fileBase: string): Alias[] {
  const aliases: Alias[] = [];
  for (const stmt of parseProgram(file, text).body) {
    const decl = declarationOf(stmt);
    if (decl?.type !== "TSTypeAliasDeclaration") continue;
    aliases.push({
      name: decl.id.name,
      decl,
      text,
      fileBase,
      rel,
      params: new Map(),
      deps: new Set(),
      body: "",
    });
  }
  return aliases;
}

function aliasesIn(dir: string, relPrefix: string): Alias[] {
  const aliases: Alias[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".ts")) continue;
    const file = join(dir, entry);
    aliases.push(
      ...aliasesInFile(file, readFileSync(file, "utf8"), `${relPrefix}${entry}`, entry.replace(/\.ts$/, "")),
    );
  }
  return aliases;
}

function crateAliases(crate: string): Alias[] {
  return aliasesIn(join(SRC_ROOT, crate), `${crate}/`);
}

function isRecordRef(node: TSType): node is TSTypeReference {
  return (
    node.type === "TSTypeReference" &&
    node.typeName.type === "Identifier" &&
    node.typeName.name === "Record"
  );
}

/** The value of a string literal type. Null for any other type. */
function stringLiteralOf(node: TSType): string | null {
  if (node.type !== "TSLiteralType" || node.literal.type !== "Literal") return null;
  return typeof node.literal.value === "string" ? node.literal.value : null;
}

function zodOf(node: TSTupleElement, ctx: Ctx, depth: number): string {
  switch (node.type) {
    case "TSStringKeyword":
      return "z.string()";
    case "TSNumberKeyword":
      return "z.number()";
    case "TSBooleanKeyword":
      return "z.boolean()";
    // ts-rs maps Rust's u64/i64 to `bigint`, but nothing on the wire is a
    // bigint: JSON has one number type, and both the engine bridge and the HTTP
    // services send these as plain numbers. A `z.bigint()` therefore rejects
    // every payload carrying one -- which it did, silently, for every friends
    // push with a pending request. Coercing accepts the number (and a numeric
    // string) while still INFERRING bigint, so the mutual-assignability assert
    // against the ts-rs type still holds.
    case "TSBigIntKeyword":
      return "z.coerce.bigint()";
    case "TSUnknownKeyword":
      return "z.unknown()";
    case "TSNeverKeyword":
      return "z.never()";
    case "TSNullKeyword":
      return "z.null()";
  }
  if (node.type === "TSParenthesizedType") return zodOf(node.typeAnnotation, ctx, depth);
  if (node.type === "TSLiteralType") {
    const lit = node.literal;
    if (lit.type === "Literal") {
      if (typeof lit.value === "boolean") return `z.literal(${lit.value})`;
      if (typeof lit.value === "string") return `z.literal(${JSON.stringify(lit.value)})`;
      if (typeof lit.value === "number") return `z.literal(${lit.value})`;
    }
    reject(`unsupported literal in ${ctx.rel}: ${textOf(ctx.text, lit)}`);
  }
  if (node.type === "TSArrayType") {
    return `z.array(${zodOf(node.elementType, ctx, depth)})`;
  }
  if (node.type === "TSTupleType") {
    const parts = node.elementTypes.map((e) => zodOf(e, ctx, depth));
    return `z.tuple([${parts.join(", ")}])`;
  }
  if (node.type === "TSUnionType") return unionOf(node.types, ctx, depth);
  if (node.type === "TSIntersectionType") {
    const [base, rec] = node.types;
    const args = rec && isRecordRef(rec) ? rec.typeArguments?.params : undefined;
    if (
      node.types.length === 2 &&
      base?.type === "TSTypeLiteral" &&
      args?.length === 2 &&
      args[0]!.type === "TSStringKeyword" &&
      args[1]!.type === "TSUnknownKeyword"
    ) {
      return `${objectOf(base, ctx, depth)}.passthrough()`;
    }
    reject(`unsupported intersection in ${ctx.rel}: ${textOf(ctx.text, node)}`);
  }
  if (node.type === "TSTypeLiteral") return objectOf(node, ctx, depth);
  if (node.type === "TSMappedType") {
    if (node.constraint.type !== "TSStringKeyword") {
      reject(`unsupported mapped type in ${ctx.rel}: ${textOf(ctx.text, node)}`);
    }
    if (!node.typeAnnotation) reject(`unsupported mapped type (no value type) in ${ctx.rel}: ${textOf(ctx.text, node)}`);
    const value = zodOf(node.typeAnnotation, ctx, depth);
    return node.optional
      ? `z.partialRecord(z.string(), ${value})`
      : `z.record(z.string(), ${value})`;
  }
  if (node.type === "TSTypeReference") {
    if (node.typeName.type !== "Identifier") {
      reject(`unsupported qualified reference in ${ctx.rel}: ${textOf(ctx.text, node)}`);
    }
    const name = node.typeName.name;
    const args = node.typeArguments?.params ?? [];
    if (name === "Array") {
      return `z.array(${zodOf(args[0]!, ctx, depth)})`;
    }
    if (name === "Record") {
      if (args[0]!.type !== "TSStringKeyword") {
        reject(`unsupported Record key in ${ctx.rel}: ${textOf(ctx.text, node)}`);
      }
      return `z.record(z.string(), ${zodOf(args[1]!, ctx, depth)})`;
    }
    if (ctx.params.has(name)) return ctx.params.get(name)!;
    if (ctx.known.has(name)) {
      if (args.length > 0) {
        const parts = args.map((a) => zodOf(a, ctx, depth));
        ctx.deps.add(name);
        return `${name}Schema(${parts.join(", ")})`;
      }
      ctx.deps.add(name);
      return `${name}Schema`;
    }
    reject(`unknown type reference "${name}" in ${ctx.rel}`);
  }
  reject(`unsupported type node ${node.type} in ${ctx.rel}`);
}

function unionOf(members: readonly TSType[], ctx: Ctx, depth: number): string {
  let nullable = false;
  const rest: TSType[] = [];
  for (const m of members) {
    if (m.type === "TSNullKeyword") {
      nullable = true;
    } else {
      rest.push(m);
    }
  }
  let expr: string;
  if (rest.length === 0) return "z.null()";
  if (rest.length === 1) {
    expr = zodOf(rest[0]!, ctx, depth);
  } else if (rest.every((m) => stringLiteralOf(m) !== null)) {
    const values = rest.map((m) => JSON.stringify(stringLiteralOf(m)));
    expr = `z.enum([${values.join(", ")}])`;
  } else {
    const parts = rest.map((m) => zodOf(m, ctx, depth));
    expr = `z.union([${parts.join(", ")}])`;
  }
  return nullable ? `${expr}.nullable()` : expr;
}

function objectOf(node: TSTypeLiteral, ctx: Ctx, depth: number): string {
  if (node.members.length === 0) return "z.object({})";
  const pad = "  ".repeat(depth + 1);
  const fields = node.members.map((m) => {
    if (m.type !== "TSPropertySignature" || !m.typeAnnotation) {
      reject(`unsupported member in ${ctx.rel}: ${textOf(ctx.text, m)}`);
    }
    const name = propertyName(m);
    if (name === null) {
      reject(`unsupported member name in ${ctx.rel}: ${textOf(ctx.text, m)}`);
    }
    const key = IDENT_RE.test(name) ? name : JSON.stringify(name);
    let expr = zodOf(m.typeAnnotation.typeAnnotation, ctx, depth + 1);
    if (m.optional) expr += ".optional()";
    return `${pad}${key}: ${expr},`;
  });
  return `z.object({\n${fields.join("\n")}\n${"  ".repeat(depth)}})`;
}

function topoSort(aliases: Alias[]): Alias[] {
  const byName = new Map(aliases.map((a) => [a.name, a]));
  const order: Alias[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (name: string, chain: string[]): void => {
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") {
      reject(`schema dependency cycle: ${[...chain, name].join(" -> ")}`);
    }
    state.set(name, "visiting");
    const a = byName.get(name)!;
    for (const dep of [...a.deps].sort()) visit(dep, [...chain, name]);
    state.set(name, "done");
    order.push(a);
  };
  for (const a of aliases.map((x) => x.name).sort()) visit(a, []);
  return order;
}

function emitCrate(crate: string): string | null {
  return emitAliases(
    crateAliases(crate),
    (a) => `@catalyst-api/${crate}/${a.fileBase}`,
    `library/catalyst-api/${crate}`,
  );
}

/** One generated module for a set of aliases, or null when there is none. */
export function emitAliases(
  aliases: Alias[],
  importOf: (a: Alias) => string,
  provenance: string,
): string | null {
  if (aliases.length === 0) return null;
  const known = new Set(aliases.map((a) => a.name));

  for (const a of aliases) {
    const params = new Map<string, string>();
    for (const tp of a.decl.typeParameters?.params ?? []) {
      params.set(tp.name.name, tp.name.name.toLowerCase());
    }
    a.params = params;
    a.deps = new Set();
    const ctx: Ctx = { rel: a.rel, text: a.text, params, deps: a.deps, known };
    a.body = zodOf(a.decl.typeAnnotation, ctx, 0);
  }

  const ordered = topoSort(aliases);

  // Grouped by module, so types that share a source file share one
  // `import type` line.
  const byModule = new Map<string, string[]>();
  for (const a of [...aliases].sort((x, y) => x.name.localeCompare(y.name))) {
    const mod = importOf(a);
    const names = byModule.get(mod);
    if (names) names.push(a.name);
    else byModule.set(mod, [a.name]);
  }
  const imports = [...byModule].map(
    ([mod, names]) => `import type { ${names.join(", ")} } from "${mod}";`,
  );

  const decls = ordered.map((a) => {
    if (a.params.size === 0) {
      return `export const ${a.name}Schema = ${a.body};`;
    }
    const tps = [...a.params.keys()]
      .map((p) => `${p} extends z.ZodType`)
      .join(", ");
    const args = [...a.params.entries()]
      .map(([P, p]) => `${p}: ${P}`)
      .join(", ");
    return `export const ${a.name}Schema = <${tps}>(${args}) =>\n  ${a.body.replaceAll("\n", "\n  ")};`;
  });

  const asserts = [...aliases]
    .sort((x, y) => x.name.localeCompare(y.name))
    .map((a) => {
      if (a.params.size === 0) {
        return `export type _Assert${a.name} = Assert<Mutual<${a.name}, z.infer<typeof ${a.name}Schema>>>;`;
      }
      const rs = `${a.name}<${[...a.params.keys()].map(() => "unknown").join(", ")}>`;
      const inst = `${a.name}Schema<${[...a.params.keys()].map(() => "z.ZodUnknown").join(", ")}>`;
      return `export type _Assert${a.name} = Assert<Mutual<${rs}, z.infer<ReturnType<typeof ${inst}>>>>;`;
    });

  return [
    `// GENERATED from ${provenance} by sites/scripts/gen-zod-schemas.mts. Do not edit.`,
    `import { z } from "zod";`,
    "",
    imports.join("\n"),
    "",
    decls.join("\n\n"),
    "",
    "type AssignableTo<Sub, Sup> = Sub extends Sup ? true : false;",
    "type Mutual<A, B> = AssignableTo<A, B> extends true ? AssignableTo<B, A> : false;",
    "type Assert<T extends true> = T;",
    "",
    asserts.join("\n"),
    "",
  ].join("\n");
}

function generateAll(): Map<string, string> {
  const files = new Map<string, string>();
  for (const crate of crateDirs()) {
    const content = emitCrate(crate);
    if (content != null) files.set(`${crate}.ts`, content);
  }
  return files;
}

function currentOutputs(): Map<string, string> {
  const files = new Map<string, string>();
  let entries: string[] = [];
  try {
    entries = readdirSync(OUT_ROOT).sort();
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".ts")) continue;
    files.set(entry, readFileSync(join(OUT_ROOT, entry), "utf8"));
  }
  return files;
}

function main(): void {
  const check = process.argv.includes("--check");
  const fresh = generateAll();

  if (fresh.size === 0) {
    fail(
      "no schema modules generated from library/catalyst-api \u{2014} a run that inspected nothing must not report success, and --write here would delete every committed module",
    );
  }

  if (check) {
    const committed = currentOutputs();
    // One list across every module. Reporting the first drift and exiting
    // would let a web-side drift hide every catalyst one behind it, so the run
    // would have to be repeated once per drifted module.
    const drifted: string[] = [];
    for (const [name, content] of fresh) {
      if (committed.get(name) !== content) {
        drifted.push(`src/data/lib/catalyst/generated-schemas/${name}`);
      }
    }
    for (const name of committed.keys()) {
      if (!fresh.has(name)) {
        drifted.push(`src/data/lib/catalyst/generated-schemas/${name} (stale)`);
      }
    }
    if (drifted.length > 0) {
      console.error("gen-zod-schemas: generated zod schemas drifted from the ts-rs bindings:");
      for (const d of drifted) console.error(`  ${d}`);
      console.error("fix: cd sites && npm run gen:schemas   # then commit the output");
      process.exit(1);
    }
    console.log(
      `gen-zod-schemas: ${fresh.size} catalyst schema modules up to date`,
    );
    return;
  }

  mkdirSync(OUT_ROOT, { recursive: true });
  for (const [name] of currentOutputs()) {
    if (!fresh.has(name)) rmSync(join(OUT_ROOT, name));
  }
  for (const [name, content] of fresh) {
    writeFileSync(join(OUT_ROOT, name), content);
  }
  console.log(
    `gen-zod-schemas: wrote ${fresh.size} schema modules to src/data/lib/catalyst/generated-schemas/`,
  );
}

// A test imports the generator without writing a module.
if (runAsCommand(import.meta.url)) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof ParseError) && !(error instanceof GeneratorError)) throw error;
    fail(error.message);
  }
}
