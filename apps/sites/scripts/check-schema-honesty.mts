/**
 * Bans zod defaults that make `safeParse` incapable of failing.
 *
 * The bug this exists to prevent, found in `wcs.ts` and shipped briefly:
 *
 *     const LiveDataSchema = z.object({
 *       data: z.object({ totalUsers: z.number(), perWorld: z.array(...) })
 *         .nullish()
 *         .transform((v) => v ?? { totalUsers: 0, perWorld: [] }),   // <- here
 *     });
 *
 * With that transform the schema cannot reject anything: an error body, an HTML
 * error page, a truncated response -- all parse "successfully" into a
 * valid-looking zero. The caller then has no way to tell "the upstream is
 * broken" from "the measurement is zero", and the UI renders a confident number
 * that was never measured.
 *
 * The distinction this enforces:
 *
 *     .transform((v) => v ?? null)   OK   -- null means "absent", which is true
 *     .transform((v) => v ?? 0)      BAN  -- 0 is a measurement nobody took
 *     .transform((v) => v ?? [])     BAN  -- [] means "we looked and found none"
 *     .transform((v) => v ?? {...})  BAN  -- a whole fabricated object
 *
 * An empty array is the sharp one: it is indistinguishable from a real empty
 * result, so "your request failed" renders as "you have no worlds".
 *
 * Generation does not solve this. A schema generated from a Rust type and
 * written this way would be exactly as wrong -- the defect is the default, not
 * the provenance.
 *
 * The same lie is also told in control flow, where no declarative chain shows
 * it. Two shapes, both of which let a parse fail and ship the value anyway:
 *
 *     const r = PlaceSchema.safeParse(raw);
 *     if (r.success) return r.data;
 *     reportSchemaDrift("Place", r.error.issues);
 *     return raw as Place;              // <- the parse rejected it; ship it
 *
 * A cast is not a check. Once the schema has rejected the payload, `as Place`
 * only stops the compiler from saying so: every field the schema existed to
 * guarantee is now whatever the upstream happened to send, the warning goes to
 * a console nobody reads, and the caller is handed a `Place`. This is worse
 * than a fabricated default, because the type now claims the value was
 * validated.
 *
 *     try { return await loadWearables(); } catch { return []; }
 *
 * A catch that returns a literal collapses every failure -- DNS, 500, abort, a
 * bug in the parser itself -- into a successful empty answer. It is `?? []` one
 * level up the call stack, with the same sharp edge: "we could not reach the
 * server" renders as "you own nothing". `null`, or letting the error propagate,
 * keeps the two apart, and the call site is the last place that difference can
 * still be told.
 *
 *   node scripts/check-schema-honesty.mts           # report
 *   node scripts/check-schema-honesty.mts --check   # exit 1 on any violation
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Argument,
  ArrowFunctionExpression,
  Expression,
  Function as FunctionNode,
  Node,
  ObjectExpression,
  PrivateIdentifier,
  ReturnStatement,
  Statement,
  TSAsExpression,
} from "oxc-parser";
import { runAsCommand } from "./run-as-command.mts";
import { applyExemptions, type SchemaExemption } from "./schema-honesty-exemptions.mts";
import {
  ParseError,
  calledMethod,
  forEachChild,
  lineAt,
  memberName,
  parseProgram,
  stringValue,
  textOf,
} from "./syntax-tree.mts";

const SITES = fileURLToPath(new URL("..", import.meta.url));
// /play's data modules and library/web-core carry a SECOND schema tree (catalyst/*.ts) that parses the
// same catalyst payloads. Scanning only sites left it unguarded regardless of syntax.
const DATA_ROOT = join(SITES, "src", "data");
const ROOTS = [
  join(DATA_ROOT, "lib"),
  join(SITES, "..", "bevy-explorer", "src", "play", "data"),
  join(SITES, "..", "..", "library", "web-core"),
];
const ALLOWLIST_PATH = join(SITES, "scripts", "schema-honesty-allow.json");

// Exemptions bind reviewed code to its justification, not to a line number.
type Rule = "fabricated-default" | "cast-after-failed-parse" | "fabricating-catch";

export interface Violation {
  file: string;
  line: number;
  text: string;
  rule: Rule;
}

function fail(message: string): never {
  console.error(`schema honesty: ${message}`);
  process.exit(1);
}

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__snapshots__") continue;
      tsFiles(full, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * True when the expression fabricates a value: anything except `null` and
 * `undefined`. `?? undefined` is pointless but not a lie, so it is allowed.
 */
function fabricatesAValue(node: Argument): boolean {
  if (node.type === "Literal" && node.raw === "null") return false;
  if (node.type === "Identifier" && node.name === "undefined") return false;
  return true;
}

/** Wrappers that change the type of an expression but never its value. */
function unwrap(node: Expression): Expression {
  if (node.type === "ParenthesizedExpression") return unwrap(node.expression);
  if (node.type === "TSAsExpression") return unwrap(node.expression);
  if (node.type === "TSSatisfiesExpression") return unwrap(node.expression);
  if (node.type === "TSNonNullExpression") return unwrap(node.expression);
  return node;
}

/**
 * The `as X` a return hands to the caller, or null when there is none.
 *
 * `as const` is skipped through: it narrows a literal the author wrote, so it
 * asserts nothing about a payload. `x as unknown as X` lands on the outer cast,
 * which is the one making the false claim.
 */
function outerCast(expr: Expression): TSAsExpression | null {
  if (expr.type === "ParenthesizedExpression") return outerCast(expr.expression);
  if (expr.type === "TSAsExpression") {
    const t = expr.typeAnnotation;
    const isConst =
      t.type === "TSTypeReference" && t.typeName.type === "Identifier" && t.typeName.name === "const";
    return isConst ? outerCast(expr.expression) : expr;
  }
  return null;
}

/**
 * An object that names its own failure is the fix, not the defect.
 *
 * `catch { return { ok: false, status: 502, error } }` hands the caller the one
 * thing a fabricated `[]` withholds: that this did not work. Flagging it would
 * teach a reader to ignore the gate, so the shape it is trying to encourage is
 * exempt by construction rather than by allowlist entry.
 */
function carriesFailure(obj: ObjectExpression): boolean {
  const FAILURE_WORDS = /^(error|errors|err|reason|message|issues|unavailable|unreachable|failed)$/i;
  const FAILURE_VALUES = /^(error|errored|unavailable|failed|failure|fixture)$/i;
  return obj.properties.some((p) => {
    if (p.type === "SpreadElement") return false;
    const name = !p.computed && p.key.type === "Identifier" ? p.key.name : "";
    if (FAILURE_WORDS.test(name)) return true;
    const v = unwrap(p.value);
    if (/^(ok|success)$/i.test(name) && v.type === "Literal" && v.value === false) return true;
    const text = stringValue(v);
    return text !== null && FAILURE_VALUES.test(text);
  });
}

function fabricatesALiteral(expr: Expression): boolean {
  const e = unwrap(expr);
  if (e.type === "ObjectExpression") return !carriesFailure(e);
  if (e.type === "ArrayExpression") return true;
  if (e.type === "Literal" && typeof e.value === "number") return true;
  const text = stringValue(e);
  return text !== null && text.length > 0;
}

/**
 * A method, a constructor or an accessor holds its parameters and body in a function expression. A declared
 * function and a method signature are functions with no body.
 */
function isFunctionish(node: Node): node is ArrowFunctionExpression | FunctionNode {
  return (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration" ||
    node.type === "TSDeclareFunction" ||
    node.type === "TSEmptyBodyFunctionExpression"
  );
}

/** Returns that belong to this body, not to a callback declared inside it. */
function ownReturns(node: Node): ReturnStatement[] {
  const out: ReturnStatement[] = [];
  const walk = (n: Node): void => {
    if (n !== node && isFunctionish(n)) return;
    if (n.type === "ReturnStatement") out.push(n);
    forEachChild(n, walk);
  };
  walk(node);
  return out;
}

function callsSafeParse(node: Node): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found) return;
    if (n.type === "CallExpression") {
      const name = calledMethod(n);
      if (name === "safeParse" || name === "safeParseAsync") {
        found = true;
        return;
      }
    }
    forEachChild(n, walk);
  };
  walk(node);
  return found;
}

/**
 * `true` when the condition holds exactly on a successful parse, `false` when
 * it holds exactly on a failed one, null when it is not about a parse result.
 */
function successPolarity(cond: Expression | PrivateIdentifier): boolean | null {
  if (cond.type === "ParenthesizedExpression") return successPolarity(cond.expression);
  // `r?.success` is a member access inside a chain.
  if (cond.type === "ChainExpression") return successPolarity(cond.expression);
  if (cond.type === "UnaryExpression" && cond.operator === "!") {
    const inner = successPolarity(cond.argument);
    return inner === null ? null : !inner;
  }
  if (cond.type === "BinaryExpression") {
    const op = cond.operator;
    if (op !== "===" && op !== "==" && op !== "!==" && op !== "!=") {
      return null;
    }
    const negated = op === "!==" || op === "!=";
    const boolOf = (e: Expression | PrivateIdentifier): boolean | null =>
      e.type === "Literal" && typeof e.value === "boolean" ? e.value : null;
    const left = boolOf(cond.left);
    const right = boolOf(cond.right);
    const literal = left ?? right;
    if (literal === null) return null;
    const polarity = successPolarity(left === null ? cond.left : cond.right);
    if (polarity === null) return null;
    return literal === !negated ? polarity : !polarity;
  }
  return memberName(cond) === "success" ? true : null;
}

function alwaysExits(stmt: Statement): boolean {
  if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") return true;
  if (stmt.type === "BlockStatement") {
    const last = stmt.body[stmt.body.length - 1];
    return last !== undefined && alwaysExits(last);
  }
  return false;
}

/**
 * The statements a function reaches only once a parse has failed: the body of
 * `if (!r.success)`, the `else` of `if (r.success)`, and everything after an
 * `if (r.success) return ...` guard -- the spelling nearly every parse helper in
 * this tree uses.
 */
function failureRegions(body: Node): Node[] {
  const out: Node[] = [];

  const walkAny = (n: Node): void => {
    if (isFunctionish(n)) return;
    if (n.type === "BlockStatement") {
      walkBlock(n.body);
      return;
    }
    forEachChild(n, walkAny);
  };

  const walkBlock = (stmts: readonly Node[]): void => {
    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i]!;
      if (st.type !== "IfStatement") {
        walkAny(st);
        continue;
      }
      const polarity = successPolarity(st.test);
      if (polarity === false) {
        out.push(st.consequent);
        if (st.alternate) walkAny(st.alternate);
        continue;
      }
      if (polarity === true) {
        if (st.alternate) {
          out.push(st.alternate);
          walkAny(st.consequent);
          continue;
        }
        if (alwaysExits(st.consequent)) {
          for (const rest of stmts.slice(i + 1)) out.push(rest);
          return;
        }
      }
      walkAny(st.consequent);
      if (st.alternate) walkAny(st.alternate);
    }
  };

  walkAny(body);
  return out;
}

/** The expressions a function-ish argument can hand back. */
function returnedExpressions(fn: Argument): Expression[] {
  if (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") return [];
  if (!fn.body) return [];
  if (fn.body.type !== "BlockStatement") return [fn.body];
  return ownReturns(fn.body).flatMap((r) => (r.argument ? [r.argument] : []));
}

/**
 * True when an expression hands back a fabricated value in place of the input.
 *
 * `?? X` was the only form the original check knew, so the same lie written any
 * other way passed silently -- `||` (which also fires on "" / 0 / false), and the
 * ternary a helper factory reaches for: `num = (d) => z.number().nullish()
 * .transform((v) => (v == null ? d : v))`. One such helper hid nine call sites.
 */
function fallbackFabricates(expr: Expression): boolean {
  if (expr.type === "ParenthesizedExpression") return fallbackFabricates(expr.expression);
  if (expr.type === "LogicalExpression") {
    return (expr.operator === "??" || expr.operator === "||") && fabricatesAValue(expr.right);
  }
  if (expr.type === "ConditionalExpression") {
    // `v == null ? X : v` and its inverse `v != null ? v : X`: one arm is the
    // input passed through, the other invents a value.
    const t = expr.consequent;
    const f = expr.alternate;
    if (f.type === "Identifier" && fabricatesAValue(t)) return true;
    if (t.type === "Identifier" && fabricatesAValue(f)) return true;
  }
  return false;
}

/** The violations in one file's text. `file` places it: the catch rule is claimed over src/data only. */
export function scan(file: string, text: string): Violation[] {
  const found: Violation[] = [];
  const seen = new Set<number>();
  // The web modules outside src/data own their own fetch idioms and swallows errors on purpose in places the
  // server tree cannot; the catch rule is only claimed over src/data.
  const inDataTree = !relative(DATA_ROOT, file).startsWith("..");

  const record = (node: Node, rule: Rule): void => {
    if (seen.has(node.start)) return;
    seen.add(node.start);
    found.push({
      file: relative(SITES, file),
      line: lineAt(text, node.start),
      text: textOf(text, node),
      rule,
    });
  };

  const visit = (node: Node): void => {
    // Match on the method name alone. Narrowing to zod specifically would need
    // type resolution, and a fallback that invents a value is suspect anywhere.
    if (node.type === "CallExpression" && node.arguments.length > 0) {
      const method = calledMethod(node);
      const arg = node.arguments[0]!;

      if (method === "transform") {
        if (returnedExpressions(arg).some(fallbackFabricates)) record(node, "fabricated-default");
      } else if (method === "default" || method === "catch") {
        // `.default(0)` / `.catch([])` are the idiomatic zod spelling of exactly
        // what this check exists to ban -- and were the largest gap. A function
        // argument (`.catch(() => [])`, including a promise catch) is the same
        // lie, so it is judged by what it returns. A callback that returns
        // nothing hands back `undefined`: the swallow in
        // `reader.cancel().catch(() => {})` invents no value.
        const isCallback = arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression";
        const fabricates = isCallback
          ? returnedExpressions(arg).some(fabricatesAValue)
          : fabricatesAValue(arg);
        if (fabricates) record(node, "fabricated-default");
      }
    }

    // A cast is the only way to return a value the parse just rejected, so the
    // branch reached on failure is where to look for one.
    if (isFunctionish(node) && node.body && callsSafeParse(node.body)) {
      for (const region of failureRegions(node.body)) {
        for (const ret of ownReturns(region)) {
          if (!ret.argument) continue;
          if (!outerCast(ret.argument)) continue;
          if (fabricatesAValue(unwrap(ret.argument))) record(ret, "cast-after-failed-parse");
        }
      }
    }

    if (inDataTree && node.type === "CatchClause") {
      for (const ret of ownReturns(node.body)) {
        if (ret.argument && fabricatesALiteral(ret.argument)) {
          record(ret, "fabricating-catch");
        }
      }
    }

    forEachChild(node, visit);
  };

  visit(parseProgram(file, text));
  return found;
}

function loadAllowlist(): SchemaExemption[] {
  if (!existsSync(ALLOWLIST_PATH)) return [];
  const parsed: unknown = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8"));
  return Array.isArray(parsed) ? (parsed as SchemaExemption[]) : [];
}

function main(): void {
  const check = process.argv.includes("--check");
  const allow = loadAllowlist();
  const all = ROOTS.filter((root) => existsSync(root))
    .flatMap((root) => tsFiles(root))
    .flatMap((file) => scan(file, readFileSync(file, "utf8")));
  const { violations, stale } = applyExemptions(all, allow);

  if (stale.length) {
    console.error("schema honesty: exemption(s) no longer match reviewed code:");
    for (const row of stale) console.error("  " + row.file + " [" + row.rule + "] " + row.text);
    console.error("Remove obsolete exemptions or review the changed expression and its justification.");
    process.exit(1);
  }

  if (!violations.length) {
    console.log("schema honesty: OK (" + allow.length + " reviewed exemptions)");
    return;
  }

  const perRule = new Map<Rule, number>();
  for (const v of violations) perRule.set(v.rule, (perRule.get(v.rule) ?? 0) + 1);
  const tally = [...perRule].map(([rule, n]) => `${n} ${rule}`).join(", ");

  console.error(`schema honesty: ${violations.length} site(s) fabricate a value (${tally})\n`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  [${v.rule}]\n    ${v.text}`);
  console.error(
    `\nA default that is not null makes safeParse unable to fail, so a broken` +
      `\nupstream renders as a real measurement. Either let the parse fail and` +
      `\nhandle the absence at the call site, or default to null.` +
      `\n\nA cast after a failed parse and a catch that returns a literal say the` +
      `\nsame thing later: the check ran, rejected the payload, and the value` +
      `\nshipped anyway. Return null, or let the failure reach the caller.` +
      `\n\nIf a fabricated value is genuinely correct here, add it to` +
      `\n  scripts/schema-honesty-allow.json  with a "why" that says what makes` +
      `\nthe fabricated value true.`,
  );
  process.exit(check ? 1 : 0);
}

// A test imports `scan` without running the check.
if (runAsCommand(import.meta.url)) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    fail(error.message);
  }
}
