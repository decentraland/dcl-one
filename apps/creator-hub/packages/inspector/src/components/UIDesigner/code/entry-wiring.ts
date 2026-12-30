/**
 * Wiring of the generated aggregator into the scene entry (`src/index.ts`).
 * Every edit is placed by AST position, so a comment or a string that mentions
 * a call or an import is never taken for one, and code sharing a line with an
 * edited statement stays.
 *
 * @module
 */
import { SETUP_GUIS } from './aggregator';
import { applyEdits, type Edit } from './emit-adapter';
import { importsName, usesOfName } from './identifiers';

interface AstNode {
  type: string;
  start: number;
  end: number;
  [k: string]: any;
}

export interface ParsedModule {
  program: AstNode;
  comments: AstNode[];
}

/** Parse a module's text; null when it has a syntax error. */
export type ParseModule = (source: string) => Promise<ParsedModule | null>;

type Step = (module: ParsedModule, source: string) => Edit[];

const SETUP_UI = 'setupUi';
const SCENE_UI = './ui';
const SETUP_GUIS_FROM = './ui/index';

function walk(node: any, visit: (node: AstNode, parent?: AstNode) => void, parent?: AstNode): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit, parent);
    return;
  }
  if (typeof node.type === 'string') visit(node, parent);
  for (const key in node) walk(node[key], visit, typeof node.type === 'string' ? node : parent);
}

const isCallTo = (node: AstNode | undefined, name: string): boolean =>
  node?.type === 'CallExpression' &&
  node.callee?.type === 'Identifier' &&
  node.callee.name === name;

/** Whether code outside the imports uses `name`: calls it, or hands it to something that does. */
const uses = (program: AstNode, name: string): boolean => usesOfName(program, name).length > 0;

function declares(program: AstNode, name: string): boolean {
  let found = importsName(program, name);
  walk(program, n => {
    if (n.type === 'FunctionDeclaration' || n.type === 'VariableDeclarator') {
      found ||= n.id?.name === name;
    }
  });
  return found;
}

/** The `name()` statements, and whether each stands in a statement list, where it can go without a trace. */
function callStatements(program: AstNode, name: string): { node: AstNode; listed: boolean }[] {
  const out: { node: AstNode; listed: boolean }[] = [];
  walk(program, (node, parent) => {
    if (node.type !== 'ExpressionStatement' || !isCallTo(node.expression, name)) return;
    const listed = ['Program', 'BlockStatement', 'SwitchCase'].includes(parent?.type ?? 'Program');
    out.push({ node, listed });
  });
  return out;
}

const lineStart = (source: string, at: number): number => source.lastIndexOf('\n', at - 1) + 1;

function lineEnd(source: string, at: number): number {
  const end = source.indexOf('\n', at);
  return end < 0 ? source.length : end;
}

/** What a statement can open with that would be read as a continuation of the line before it. */
const CONTINUES = /[([`+\-/]/;

/** The first character of code after `at`; comments in between don't count. */
function nextCodeChar(source: string, at: number, comments: AstNode[]): string {
  let i = at;
  while (i < source.length) {
    const comment = comments.find(c => c.start === i);
    if (comment) i = comment.end;
    else if (/\s/.test(source[i])) i++;
    else return source[i];
  }
  return '';
}

function removeCall(
  source: string,
  { node, listed }: { node: AstNode; listed: boolean },
  comments: AstNode[],
): Edit {
  if (!listed) return { start: node.start, end: node.end, text: '{}' };
  // The call's semicolon may be what keeps the statements around it apart.
  if (source[node.end - 1] === ';' && CONTINUES.test(nextCodeChar(source, node.end, comments))) {
    return { start: node.start, end: node.end, text: ';' };
  }
  const from = lineStart(source, node.start);
  const alone =
    source.slice(from, node.start).trim() === '' &&
    source.slice(node.end, lineEnd(source, node.end)).trim() === '';
  // The line goes with its own break: the one before it belongs to a line that may be removed too.
  if (alone) {
    return { start: from, end: Math.min(lineEnd(source, node.end) + 1, source.length), text: '' };
  }
  let end = node.end;
  while (source[end] === ' ' || source[end] === '\t') end++;
  return { start: node.start, end, text: '' };
}

/** Take the import of `name` out of the statement that imports it from `from`; the statement goes when nothing else is left in it. */
function dropImport(program: AstNode, source: string, name: string, from: string): Edit[] {
  const edits: Edit[] = [];
  for (const stmt of program.body as AstNode[]) {
    if (stmt.type !== 'ImportDeclaration' || stmt.source?.value !== from) continue;
    const specs = (stmt.specifiers ?? []) as AstNode[];
    const i = specs.findIndex(s => s.type === 'ImportSpecifier' && s.imported?.name === name);
    if (i < 0) continue;
    if (specs.length === 1) {
      const eol = lineEnd(source, stmt.end);
      const end = source.slice(stmt.end, eol).trim() === '' ? eol + 1 : stmt.end;
      edits.push({ start: stmt.start, end: Math.min(end, source.length), text: '' });
    } else if (specs[i + 1]) {
      edits.push({ start: specs[i].start, end: specs[i + 1].start, text: '' });
    } else if (specs[i - 1].type === 'ImportSpecifier') {
      edits.push({ start: specs[i - 1].end, end: specs[i].end, text: '' });
    } else {
      const end = source.indexOf('}', specs[i].end) + 1;
      edits.push({ start: specs[i - 1].end, end, text: '' });
    }
  }
  return edits;
}

/** The local name `name` is imported under from `from`. */
function importedAs(program: AstNode, name: string, from: string): string | undefined {
  for (const stmt of program.body as AstNode[]) {
    if (stmt.type !== 'ImportDeclaration' || stmt.source?.value !== from) continue;
    for (const s of (stmt.specifiers ?? []) as AstNode[]) {
      if (s.type === 'ImportSpecifier' && s.imported?.name === name) return s.local?.name;
    }
  }
  return undefined;
}

/** Replace the import of `name` from `from`, and every use of it, by `next`, which the caller imports. A call is dropped instead where `next` is called already. */
function replaceSetup(name: string, from: string, next: string): Step {
  return ({ program, comments }, source) => {
    const local = importedAs(program, name, from);
    if (!local) return [];
    const dropped = uses(program, next) ? callStatements(program, local) : [];
    const gone = (n: AstNode) => dropped.some(d => d.node.start <= n.start && n.end <= d.node.end);
    const renamed = usesOfName(program, local)
      .filter(u => !gone(u.node))
      .map(({ node, shorthand }) => ({
        start: node.start,
        end: node.end,
        text:
          shorthand === 'property'
            ? `${local}: ${next}`
            : shorthand === 'export'
              ? `${next} as ${local}`
              : next,
      }));
    return [
      ...dropImport(program, source, name, from),
      ...dropped.map(d => removeCall(source, d, comments)),
      ...renamed,
    ];
  };
}

/** Import `name` on the entry's first line, unless the entry has it already or never uses it. */
const importIfUsed =
  (name: string, from: string): Step =>
  ({ program }) =>
    uses(program, name) && !declares(program, name)
      ? [{ start: 0, end: 0, text: `import { ${name} } from '${from}'\n` }]
      : [];

function findMainBody(program: AstNode): AstNode | undefined {
  for (const stmt of program.body as AstNode[]) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
    if (decl?.type === 'FunctionDeclaration' && decl.id?.name === 'main') return decl.body;
    if (decl?.type !== 'VariableDeclaration') continue;
    for (const d of (decl.declarations ?? []) as AstNode[]) {
      if (d.id?.name === 'main' && d.init?.body?.type === 'BlockStatement') return d.init.body;
    }
  }
  return undefined;
}

/** Call `setupGuis()` after the scene's own `setupUi()` line, else first thing in `main`. */
const addSetupGuisCall: Step = ({ program }, source) => {
  if (uses(program, SETUP_GUIS)) return [];
  const own = callStatements(program, SETUP_UI).find(
    ({ node, listed }) =>
      listed && source.slice(lineStart(source, node.start), node.start).trim() === '',
  )?.node;
  if (own) {
    const eol = lineEnd(source, own.end);
    const rest = source.slice(own.end, eol).trim();
    // Code after the call on its line may close `main`, so the new call goes right after the old one.
    const at = rest === '' || rest.startsWith('//') ? eol : own.end;
    const indent = source.slice(lineStart(source, own.start), own.start);
    // The scene's own semicolon may be what separates its call from the next statement.
    const semi = source[own.end - 1] === ';' ? ';' : '';
    return [{ start: at, end: at, text: `\n${indent}${SETUP_GUIS}()${semi}` }];
  }
  const body = findMainBody(program);
  if (!body) return [];
  const at = body.start + 1;
  const first = (body.body as AstNode[])[0];
  // A statement opening with one of these would be read as a continuation of the call.
  const semi = first && CONTINUES.test(source[first.start]) ? ';' : '';
  // A `main` written on one line has its body after the brace: the call gets a line of its own.
  const rest = source.slice(at, lineEnd(source, at)).trim();
  const after = rest === '' || rest.startsWith('//') ? '' : '\n';
  return [{ start: at, end: at, text: `\n  ${SETUP_GUIS}()${semi}${after}` }];
};

/** The scene template ships its `setupUi()` call commented out: enable a comment that is that call and nothing else. */
const enableCommentedSetupUi: Step = ({ program, comments }, source) => {
  if (uses(program, SETUP_UI)) return [];
  const commented = comments.find(
    c =>
      c.type === 'Line' &&
      /^\s*setupUi\s*\(\s*\)\s*;?\s*$/.test(c.value) &&
      source.slice(lineStart(source, c.start), c.start).trim() === '',
  );
  if (!commented) return [];
  const { start, end, value } = commented;
  const semi =
    value.includes(';') || CONTINUES.test(nextCodeChar(source, end, comments)) ? ';' : '';
  return [{ start, end, text: `${SETUP_UI}()${semi}` }];
};

/** Run `steps` one after another, each on the text the one before it left; null when a text can't be parsed. */
async function run(source: string, parse: ParseModule, steps: Step[]): Promise<string | null> {
  let text = source;
  for (const step of steps) {
    const module = await parse(text);
    if (!module) return null;
    text = applyEdits(text, step(module, text));
  }
  return (await parse(text)) ? text : null;
}

export interface WiredEntry {
  source: string;
  /** Whether the entry uses the aggregator's setup function. */
  used: boolean;
}

async function wired(
  source: string,
  parse: ParseModule,
  steps: Step[],
  name: string,
): Promise<WiredEntry | null> {
  const next = await run(source, parse, steps);
  const module = next === null ? null : await parse(next);
  return next === null || !module ? null : { source: next, used: uses(module.program, name) };
}

/**
 * Wire `setupGuis()`, for a scene whose own `src/ui.tsx` holds the `./ui` path. The scene's
 * `./ui` import and calls are left alone, except a `setupUi` the editor wired while the
 * aggregator was `./ui`: unless `sceneExportsSetupUi`, that import no longer resolves, so its
 * uses become `setupGuis`. Null when the entry can't be parsed.
 */
export function wireSetupGuis(
  source: string,
  parse: ParseModule,
  sceneExportsSetupUi: boolean,
): Promise<WiredEntry | null> {
  const steps = sceneExportsSetupUi ? [] : [replaceSetup(SETUP_UI, SCENE_UI, SETUP_GUIS)];
  steps.push(addSetupGuisCall, importIfUsed(SETUP_GUIS, SETUP_GUIS_FROM));
  return wired(source, parse, steps, SETUP_GUIS);
}

/** Wire `setupUi()`, for an aggregator that is `./ui`, undoing `wireSetupGuis`. Null when the entry can't be parsed. */
export function wireSetupUi(source: string, parse: ParseModule): Promise<WiredEntry | null> {
  return wired(
    source,
    parse,
    [
      replaceSetup(SETUP_GUIS, SETUP_GUIS_FROM, SETUP_UI),
      enableCommentedSetupUi,
      importIfUsed(SETUP_UI, SCENE_UI),
    ],
    SETUP_UI,
  );
}

/** Whether the module exports `setupUi`. `export *` may re-export it from another module, which only that module can say, so it counts. */
export function exportsSetupUi(program: AstNode): boolean {
  return (program.body as AstNode[]).some(stmt => {
    if (stmt.type === 'ExportAllDeclaration') return true;
    if (stmt.type !== 'ExportNamedDeclaration') return false;
    const decl = stmt.declaration as AstNode | undefined;
    if (decl?.id?.name === SETUP_UI) return true;
    if (((decl?.declarations ?? []) as AstNode[]).some(d => d.id?.name === SETUP_UI)) return true;
    return ((stmt.specifiers ?? []) as AstNode[]).some(
      s => (s.exported?.name ?? s.exported?.value) === SETUP_UI,
    );
  });
}
