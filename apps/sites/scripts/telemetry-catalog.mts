// The compiler's API for scripts. The package names these entry points `unstable`: they can change in any
// release, so `typescript` is pinned to an exact version and this script is the only file that imports them.
import * as ts from "typescript/unstable/ast";
import {
  API,
  isNumberLiteralType,
  isStringLiteralType,
  isUnionType,
  SignatureKind,
  SymbolFlags,
  TypeFlags,
  type Checker,
  type Signature,
  type Type,
} from "typescript/unstable/sync";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Node } from "oxc-parser";
import { runAsCommand } from "./run-as-command.mts";
import { ParseError, forEachChild, parseProgram } from "./syntax-tree.mts";

const SITES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The files of an app that the script reads and writes, from the directory that holds its tsconfig.json. */
export type Layout = {
  root: string;
  app: string;
  eventsDir: string;
  eventsEntry: string;
  trackFile: string;
  contractPath: string;
};

export function layoutOf(root: string): Layout {
  const telemetry = path.join(root, "src", "core", "lib", "telemetry");
  return {
    root,
    app: path.join(root, "src"),
    eventsDir: path.join(telemetry, "events"),
    eventsEntry: path.join(telemetry, "events.ts"),
    trackFile: path.join(telemetry, "track.ts"),
    contractPath: path.join(telemetry, "telemetry-contract.json"),
  };
}

type Surface = [slug: string, typeName: string, match: RegExp];

const SURFACES: Surface[] = [
  ["loading", "LoadingEvents", /^explorer_loading_/],
  ["client", "ClientEvents", /^cl_/],
  ["creator-hub", "CreatorHubEvents", /^(ch|bd|creator|create)_/],
  ["landings", "LandingsEvents", /^(lp|landings?|cast|report|jump)_/],
  ["marketplace", "MarketplaceEvents", /^(mk|cart|pack)_/],
  ["misc", "MiscEvents", /./],
];

type PropInfo = { name: string; type: string; optional: boolean };
type Shape = { loose: boolean; props: PropInfo[] };
type PropAcc = { types: Set<string>; present: number; optional: boolean };
type EventEntry = { props: Map<string, PropAcc>; sites: string[]; shapeCount: number };
type DynamicEntry = { site: string; callee: string; argType?: string };
export type HarvestResult = { events: Map<string, EventEntry>; dynamic: DynamicEntry[] };

/** The app's source files and the type checker they are bound to. */
export type CheckedSources = { checker: Checker; sources: ts.SourceFile[] };

/**
 * An answer of the type checker that the API declares as possibly absent. An absent one is an error that names
 * the call: a call skipped for it would read as "not a track call", and the catalog check would pass without it.
 */
function answered<T>(answer: T | undefined, question: string, site: string): T {
  if (answer === undefined) throw new Error(`${site}: the type checker gave no ${question}`);
  return answer;
}

function isTrackContextParam(checker: Checker, sig: Signature, index: number, site: string): boolean {
  const p = sig.getParameters()[index];
  if (!p) return false;
  // The type comes from the symbol: its declaration can be in a file outside src/, which is never fetched.
  const t = answered(checker.getTypeOfSymbol(p), `type for parameter ${index + 1} of the callee`, site);
  return checker.typeToString(t) === "TrackContext";
}

/** `typeToString` takes the checker's type-format flags as a number; bit 0 prints a long type in full. */
const NO_TRUNCATION = 1;

/**
 * TypeScript 7.0.2: the compiler process panics ("slice bounds out of range") when it sends a file in which a
 * numeric literal ends nearer to the start of the file than its normalized text is long. `const WEI = 1e18;`
 * on the first line does: the literal is sent as 1000000000000000000. Spaces before the first line move the
 * literal and change neither a type nor a line number, so the compiler reads a file that fails behind them.
 * Only the files under src/ are fetched from the compiler, here, so only they can need it.
 */
const PADDING = " ".repeat(32);

/** That panic, as the API throws it: the message is the compiler's stack trace. */
function isNumericLiteralPanic(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("panic: runtime error: slice bounds out of range") &&
    error.message.includes("recordExtendedData_NumericLiteral")
  );
}

/**
 * The app's source files, parsed and bound to a type checker. The compiler is the child process `api` owns; it
 * reads the text of a file in `padded` from there, and is told of each file added to it.
 */
export function loadProgram(api: API, padded: Map<string, string>, at: Layout): CheckedSources {
  const configPath = path.join(at.root, "tsconfig.json");
  let changed: string[] = [];
  for (;;) {
    const snapshot = api.updateSnapshot({
      openProjects: [configPath],
      ...(changed.length > 0 ? { fileChanges: { changed } } : {}),
    });
    const project = snapshot.getProject(configPath);
    if (!project) throw new Error(`failed to open ${configPath}`);
    const sources: ts.SourceFile[] = [];
    changed = [];
    for (const file of project.program.getSourceFileNames()) {
      if (!file.startsWith(at.app + path.sep)) continue;
      let source: ts.SourceFile | undefined;
      try {
        source = project.program.getSourceFile(file);
      } catch (error) {
        if (padded.has(file) || !isNumericLiteralPanic(error)) throw error;
        padded.set(file, PADDING + fs.readFileSync(file, "utf8"));
        changed.push(file);
        continue;
      }
      if (!source) throw new Error(`the program lists ${file} but the compiler has no source file for it`);
      sources.push(source);
    }
    if (changed.length === 0) {
      // On stderr, so a run shows whether the workaround still fires.
      for (const file of padded.keys()) {
        console.error(`telemetry-catalog: padded ${path.relative(at.root, file)} for the TypeScript 7.0.2 numeric literal panic`);
      }
      return { checker: project.checker, sources };
    }
    snapshot.dispose();
  }
}

/**
 * `page()` and `identify()` in telemetry/track.ts: they take a TrackContext but send no event. Resolving a
 * declaration fetches its file, so only a declaration in track.ts, which is loaded, is resolved.
 */
function isPageOrIdentify(sig: Signature, track: ts.SourceFile): boolean {
  const handle = sig.declaration;
  if (!handle || handle.kind !== ts.SyntaxKind.FunctionDeclaration || handle.path !== track.path) return false;
  const decl = handle.resolve();
  if (!decl || !ts.isFunctionDeclaration(decl) || !decl.name) return false;
  return decl.name.text === "page" || decl.name.text === "identify";
}

function calleeName(node: ts.CallExpression): string | null {
  const e = node.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return null;
}

function isForwardedParam(checker: Checker, expr: ts.Expression): boolean {
  if (!ts.isIdentifier(expr)) return false;
  const sym = checker.getSymbolAtLocation(expr);
  return sym?.valueDeclaration?.kind === ts.SyntaxKind.Parameter;
}

function isCastExpr(expr: ts.Expression): boolean {
  let e: ts.Expression = expr;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return (
    ts.isAsExpression(e) ||
    ts.isTypeAssertion(e) ||
    ts.isSatisfiesExpression(e)
  );
}

function stringLiterals(checker: Checker, expr: ts.Expression, site: string): string[] | null {
  const t = answered(checker.getTypeAtLocation(expr), "type for the event name", site);
  if (isStringLiteralType(t)) return [t.value];
  if (isUnionType(t)) {
    const out: string[] = [];
    for (const m of t.getTypes()) {
      if (!isStringLiteralType(m)) return null;
      out.push(m.value);
    }
    return out;
  }
  return null;
}

/**
 * A type the compiler printed, with the members of every union in it sorted: in an array, a tuple, a type
 * argument, a property of an object type, at any depth. The text is parsed as a type, and each union in the tree
 * is written again from its members.
 */
export function withSortedUnions(printed: string): string {
  if (!printed.includes("|")) return printed;
  const text = `type Printed = ${printed};`;
  const [alias, ...rest] = parseProgram("printed-type.ts", text).body;
  if (alias?.type !== "TSTypeAliasDeclaration" || rest.length > 0) throw new ParseError(`not one type: ${printed}`);
  const sorted = (node: Node): string => {
    if (node.type === "TSUnionType") {
      // The members are all of the union's text but the bars: a parenthesized member is a node with its parentheses.
      const between = node.types.slice(1).map((member, i) => text.slice(node.types[i]!.end, member.start));
      if (node.types[0]!.start !== node.start || node.types.at(-1)!.end !== node.end || !between.every((bar) => bar.trim() === "|")) {
        throw new ParseError(`a union with text outside its members: ${text.slice(node.start, node.end)}`);
      }
      return [...new Set(node.types.map(sorted))].sort().join(" | ");
    }
    const children: Node[] = [];
    forEachChild(node, (child) => {
      // A shorthand property (`{ a }` in a destructured parameter) has its one name as key and as value.
      if (node.type === "Property" && node.shorthand && child === node.key) return;
      children.push(child);
    });
    let out = "";
    let at = node.start;
    for (const child of children.sort((a, b) => a.start - b.start)) {
      if (child.start < at) throw new ParseError(`overlapping nodes in ${text.slice(node.start, node.end)}`);
      out += text.slice(at, child.start) + sorted(child);
      at = child.end;
    }
    return out + text.slice(at, node.end);
  };
  return sorted(alias.typeAnnotation);
}

/**
 * A type as the catalog prints it. The members of every union are sorted, here for the type itself and in
 * `withSortedUnions` for the unions inside what the compiler prints, so the catalog does not follow the order
 * a compiler holds them in.
 */
function typeText(checker: Checker, t: Type, site: string): string {
  if (isUnionType(t)) {
    const parts = t.getTypes().map((m) => typeText(checker, m, site));
    return [...new Set(parts)].sort().join(" | ");
  }
  if (isStringLiteralType(t)) return JSON.stringify(t.value);
  if (isNumberLiteralType(t)) return String(t.value);
  if (t.flags & TypeFlags.BooleanLiteral) return checker.typeToString(t);
  const printed = checker.typeToString(t, undefined, NO_TRUNCATION);
  try {
    return withSortedUnions(printed);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    throw new Error(`${site}: cannot sort the unions of a type as the compiler prints it (${error.message}): ${printed}`);
  }
}

function propsShape(checker: Checker, expr: ts.Node, site: string): Shape {
  const located = answered(checker.getTypeAtLocation(expr), "type for the event properties", site);
  const t = answered(checker.getWidenedType(located), "widened type for the event properties", site);
  if (checker.getIndexInfosOfType(t).length > 0) return { loose: true, props: [] };
  const props: PropInfo[] = [];
  for (const p of checker.getPropertiesOfType(t)) {
    const pt = answered(
      checker.getWidenedType(checker.getTypeOfSymbolAtLocation(p, expr)),
      `widened type for the property ${p.name}`,
      site,
    );
    props.push({
      name: p.name,
      type: typeText(checker, pt, site),
      optional: !!(p.flags & SymbolFlags.Optional),
    });
  }
  return { loose: false, props };
}

export function harvest({ checker, sources }: CheckedSources, at: Layout): HarvestResult {
  const events = new Map<string, EventEntry>();
  const dynamic: DynamicEntry[] = [];
  const track = sources.find((sf) => sf.fileName === at.trackFile);
  if (!track) throw new Error(`${at.trackFile} is not in the program`);

  const record = (names: string[], shape: Shape | undefined, site: string): void => {
    for (const name of names) {
      let entry = events.get(name);
      if (!entry) {
        entry = { props: new Map(), sites: [], shapeCount: 0 };
        events.set(name, entry);
      }
      entry.sites.push(site);
      if (!shape || shape.loose) continue;
      entry.shapeCount += 1;
      for (const p of shape.props) {
        let acc = entry.props.get(p.name);
        if (!acc) {
          acc = { types: new Set(), present: 0, optional: false };
          entry.props.set(p.name, acc);
        }
        acc.types.add(p.type);
        acc.present += 1;
        if (p.optional) acc.optional = true;
      }
    }
  };

  for (const sf of sources) {
    const file = sf.fileName;
    if (/\.test\.tsx?$/.test(file)) continue;
    if (file.startsWith(at.eventsDir + path.sep) || file === at.eventsEntry) continue;
    const rel = path.relative(at.root, file);

    const visit = (node: ts.Node): void => {
      node.forEachChild(visit);
      if (!ts.isCallExpression(node)) return;
      const name = calleeName(node);
      if (!name) return;
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
      const site = `${rel}:${line + 1}`;
      const sigType = answered(checker.getTypeAtLocation(node.expression), "type for the callee", site);
      const sigs = checker.getSignaturesOfType(sigType, SignatureKind.Call);
      if (sigs.length !== 1) return;
      const sig = sigs[0]!;

      if (sig.parameters.length < 3 || !isTrackContextParam(checker, sig, 2, site)) return;
      // A Segment page name or an identified user id is not an event of the contract.
      if (isPageOrIdentify(sig, track)) return;
      if (isForwardedParam(checker, node.arguments[0]!)) return;
      const names =
        node.arguments[0] &&
        !isCastExpr(node.arguments[0]) &&
        stringLiterals(checker, node.arguments[0], site);
      if (names && name === "trackCreatorFunnel") {
        const shape = node.arguments[1] && propsShape(checker, node.arguments[1], site);
        if (shape && !shape.loose) {
          shape.props.push({ name: "funnel_step", type: "number", optional: false });
        }
        record(names, shape, site);
        return;
      }
      if (!names) {
        const first = node.arguments[0];
        const t = first ? checker.typeToString(answered(checker.getTypeAtLocation(first), "type for the event name", site)) : "?";
        dynamic.push({ site, callee: name, argType: t });
        return;
      }
      const shape = node.arguments[1] && propsShape(checker, node.arguments[1], site);
      record(names, shape, site);
    };
    visit(sf);
  }
  return { events, dynamic };
}

function normalizeUnion(typeStrings: Iterable<string>): { type: string; optional: boolean } {
  const tokens = new Set<string>();
  let optional = false;
  for (const s of typeStrings) {
    const parts = /[<(]/.test(s) ? [s] : s.split(" | ");
    for (const p of parts) tokens.add(p);
  }
  if (tokens.delete("undefined")) optional = true;
  if (tokens.has("string")) {
    for (const t of [...tokens]) if (/^"/.test(t)) tokens.delete(t);
  }
  if (tokens.has("number")) {
    for (const t of [...tokens]) if (/^-?\d/.test(t)) tokens.delete(t);
  }
  if (tokens.has("boolean") || (tokens.has("true") && tokens.has("false"))) {
    tokens.delete("true");
    tokens.delete("false");
    tokens.add("boolean");
  }
  return { type: [...tokens].sort().join(" | ") || "undefined", optional };
}

function mergedProps(entry: EventEntry): (PropInfo & { typeCount: number })[] {
  const out: (PropInfo & { typeCount: number })[] = [];
  for (const [name, acc] of [...entry.props.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const norm = normalizeUnion(acc.types);
    out.push({
      name,
      type: norm.type,
      optional: norm.optional || acc.optional || acc.present < entry.shapeCount,
      typeCount: acc.types.size,
    });
  }
  return out;
}

function report({ events, dynamic }: HarvestResult): void {
  const out = { eventCount: events.size, dynamicCount: dynamic.length, events: {} as Record<string, unknown>, dynamic };
  for (const name of [...events.keys()].sort()) {
    const entry = events.get(name)!;
    out.events[name] = {
      sites: entry.sites,
      shapeCount: entry.shapeCount,
      props: mergedProps(entry),
    };
  }
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

function draft({ events }: HarvestResult): void {
  const lines: string[] = [];
  for (const name of [...events.keys()].sort()) {
    const entry = events.get(name)!;
    const props = mergedProps(entry);
    if (props.length === 0) {
      lines.push(`  ${JSON.stringify(name)}: Record<string, never>;`);
      continue;
    }
    lines.push(`  ${JSON.stringify(name)}: {`);
    for (const p of props) {
      const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p.name) ? p.name : JSON.stringify(p.name);
      lines.push(`    ${key}${p.optional ? "?" : ""}: ${p.type};`);
    }
    lines.push("  };");
  }
  process.stdout.write(`export type TelemetryEvents = {\n${lines.join("\n")}\n};\n`);
}

function eventEntryLines(name: string, entry: EventEntry, indent: string): string[] {
  const props = mergedProps(entry);
  const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
  if (props.length === 0) return [`${indent}${key}: Record<string, never>;`];
  const lines = [`${indent}${key}: {`];
  for (const p of props) {
    const pk = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p.name) ? p.name : JSON.stringify(p.name);
    lines.push(`${indent}  ${pk}${p.optional ? "?" : ""}: ${p.type};`);
  }
  lines.push(`${indent}};`);
  return lines;
}

function write({ events }: HarvestResult, at: Layout): void {
  const grouped = new Map<string, string[]>(SURFACES.map(([slug]) => [slug, []]));
  for (const name of [...events.keys()].sort()) {
    const found = SURFACES.find(([, , re]) => re.test(name))!;
    grouped.get(found[0])!.push(name);
  }
  fs.mkdirSync(at.eventsDir, { recursive: true });
  for (const [slug, typeName] of SURFACES) {
    const lines = [`export type ${typeName} = {`];
    for (const name of grouped.get(slug)!) {
      lines.push(...eventEntryLines(name, events.get(name)!, "  "));
    }
    lines.push("};");
    fs.writeFileSync(path.join(at.eventsDir, `${slug}.ts`), lines.join("\n") + "\n");
    console.log(`wrote events/${slug}.ts (${grouped.get(slug)!.length} events)`);
  }
  const entry: string[] = [];
  for (const [slug, typeName] of SURFACES) {
    entry.push(`import type { ${typeName} } from "./events/${slug}";`);
  }
  entry.push("");
  entry.push(
    `export type TelemetryEvents = ${SURFACES.map(([, t]) => t).join(" &\n  ")};`,
  );
  entry.push("");
  entry.push("export type TelemetryEventName = keyof TelemetryEvents;");
  fs.writeFileSync(at.eventsEntry, entry.join("\n") + "\n");
  console.log(`wrote events.ts (${events.size} events)`);
}

export function catalogKeys({ sources }: CheckedSources, at: Layout): Set<string> {
  const keys = new Set<string>();
  for (const sf of sources) {
    const file = sf.fileName;
    if (file !== at.eventsEntry && !file.startsWith(at.eventsDir + path.sep)) continue;
    const visit = (node: ts.Node): void => {
      node.forEachChild(visit);
      if (!ts.isTypeAliasDeclaration(node) || !/Events$/.test(node.name.text)) return;
      const collect = (typeNode: ts.TypeNode): void => {
        if (ts.isTypeLiteralNode(typeNode)) {
          for (const m of typeNode.members) {
            if (!ts.isPropertySignatureDeclaration(m) || !m.name) continue;
            if (ts.isStringLiteral(m.name) || ts.isIdentifier(m.name)) {
              keys.add(m.name.text);
            }
          }
        } else if (ts.isIntersectionTypeNode(typeNode)) {
          typeNode.types.forEach(collect);
        }
      };
      collect(node.type);
    };
    visit(sf);
  }
  return keys;
}

function check(cataloged: Set<string>, { events, dynamic }: HarvestResult): number {
  const used = new Set(events.keys());
  const missing = [...used].filter((k) => !cataloged.has(k)).sort();
  const stale = [...cataloged].filter((k) => !used.has(k)).sort();
  if (missing.length === 0 && stale.length === 0 && dynamic.length === 0) {
    console.log(`telemetry catalog in sync: ${used.size} events`);
    return 0;
  }
  for (const k of missing) {
    console.error(
      `uncataloged event: ${k} (${events.get(k)!.sites.slice(0, 3).join(", ")})`,
    );
  }
  for (const k of stale) console.error(`cataloged but never emitted: ${k}`);
  for (const d of dynamic) {
    console.error(`non-literal event name at ${d.site} (${d.argType ?? d.callee})`);
  }
  console.error(
    "fix: update sites/src/core/lib/telemetry/events.ts (draft: node scripts/telemetry-catalog.mts --draft)",
  );
  return 1;
}

// Machine-readable event contract: events.ts is compile-time-only and erased at
// runtime, so this emits a checked-in JSON contract \u{2014} event names + per-prop
// structured kinds/enums \u{2014} that runtime consumers read instead (metric-ref
// gate, track.ts's emit-path validator).
// Generated from the SAME harvest as events.ts, so the two never drift;
// `--check` verifies it is in sync.

type ContractProp = { kind: string; values?: (string | number)[]; optional: boolean };
type ContractEvent = { loose: boolean; props: Record<string, ContractProp> };

function classifyType(typeStr: string): { kind: string; values?: (string | number)[] } {
  const t = typeStr.trim();
  if (t === "string") return { kind: "string" };
  if (t === "number") return { kind: "number" };
  if (t === "boolean") return { kind: "boolean" };
  // Anything with a generic/object/tuple bracket is not a flat literal union.
  const tokens = /[<({[]/.test(t) ? [t] : t.split(" | ").map((s) => s.trim());
  const strVals: string[] = [];
  const numVals: number[] = [];
  let allStr = true;
  let allNum = true;
  for (const tok of tokens) {
    if (/^".*"$/.test(tok)) {
      allNum = false;
      try {
        strVals.push(JSON.parse(tok) as string);
      } catch {
        allStr = false;
      }
    } else if (/^-?\d+(\.\d+)?$/.test(tok)) {
      allStr = false;
      numVals.push(Number(tok));
    } else {
      allStr = false;
      allNum = false;
    }
  }
  if (allStr && strVals.length) return { kind: "enum-string", values: strVals.sort() };
  if (allNum && numVals.length) return { kind: "enum-number", values: numVals.sort((a, b) => a - b) };
  return { kind: "unknown" };
}

function buildContract({ events }: HarvestResult): {
  version: number;
  contextProps: Record<string, ContractProp>;
  events: Record<string, ContractEvent>;
} {
  const evOut: Record<string, ContractEvent> = {};
  for (const name of [...events.keys()].sort()) {
    const entry = events.get(name)!;
    const props: Record<string, ContractProp> = {};
    for (const p of mergedProps(entry)) {
      const c = classifyType(p.type);
      props[p.name] = {
        kind: c.kind,
        ...(c.values ? { values: c.values } : {}),
        optional: p.optional,
      };
    }
    // shapeCount === 0 means no call site ever gave a typed props object (a
    // forwarded/loose arg): don't over-validate \u{2014} accept any props.
    evOut[name] = { loose: entry.shapeCount === 0, props };
  }
  return {
    version: 1,
    // story/variant are injected into every event's `properties` by
    // buildSegmentBody (track.ts); validators always allow them.
    contextProps: {
      story: { kind: "string", optional: true },
      variant: { kind: "string", optional: true },
    },
    events: evOut,
  };
}

function contractJson(data: HarvestResult): string {
  return JSON.stringify(buildContract(data), null, 2) + "\n";
}

function contractWrite(data: HarvestResult, at: Layout): void {
  fs.writeFileSync(at.contractPath, contractJson(data));
  console.log(
    `wrote ${path.relative(at.root, at.contractPath)} (${data.events.size} events)`,
  );
}

function contractCheck(data: HarvestResult, at: Layout): number {
  const want = contractJson(data);
  const have = fs.existsSync(at.contractPath) ? fs.readFileSync(at.contractPath, "utf8") : "";
  if (want === have) {
    console.log(`telemetry contract in sync: ${data.events.size} events`);
    return 0;
  }
  console.error(
    "telemetry contract out of date \u{2014} run: node scripts/telemetry-catalog.mts --contract",
  );
  return 1;
}

/**
 * Runs `read` with a compiler process for the project in `root`, and closes the API once `read` has returned.
 * An error of `read` leaves as it is, with the API open: `close` sends requests to the process first, and when
 * the process has died those fail and would be thrown in place of the first error. The package stops a process
 * left open: it does not keep the event loop alive, and it is killed when this process exits.
 */
export function withCompiler<T>(root: string, read: (api: API, padded: Map<string, string>) => T): T {
  const padded = new Map<string, string>();
  // The compiler asks `readFile` for the text of each file; `undefined` makes it read the file from the disk.
  const api = new API({ cwd: root, fs: { readFile: (file) => padded.get(file) } });
  const result = read(api, padded);
  api.close();
  return result;
}

/** The track calls of an app and the events its catalog lists. */
export function readApp(at: Layout): { data: HarvestResult; cataloged: Set<string> } {
  return withCompiler(at.root, (api, padded) => {
    const program = loadProgram(api, padded, at);
    return { data: harvest(program, at), cataloged: catalogKeys(program, at) };
  });
}

function main(): void {
  const mode = process.argv.includes("--check")
    ? "check"
    : process.argv.includes("--draft")
      ? "draft"
      : process.argv.includes("--write")
        ? "write"
        : process.argv.includes("--contract")
          ? "contract"
          : "report";
  const at = layoutOf(SITES);
  const { data, cataloged } = readApp(at);
  if (mode === "report") report(data);
  else if (mode === "draft") draft(data);
  else if (mode === "write") {
    write(data, at);
    contractWrite(data, at);
  } else if (mode === "contract") contractWrite(data, at);
  else {
    const nameStatus = check(cataloged, data);
    const contractStatus = contractCheck(data, at);
    process.exit(nameStatus || contractStatus);
  }
}

// A test imports the functions without reading the app.
if (runAsCommand(import.meta.url)) main();
