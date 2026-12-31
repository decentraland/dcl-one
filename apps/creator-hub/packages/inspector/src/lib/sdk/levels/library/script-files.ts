import type { ParserPlugin } from '@babel/parser';
import { parse } from '@babel/parser';

import { normalizePath } from '../../../utils/path-utils';

export type ScriptSource = {
  /** What it imports, as it is written there. */
  imports: Set<string>;
  /** The files of the project that its code names in a text, which nothing can keep up to date. */
  named: Set<string>;
};

type AstNode = { type: string } & Record<string, unknown>;

const isNode = (value: unknown): value is AstNode =>
  typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string';

function* walk(value: unknown): Iterable<AstNode> {
  if (Array.isArray(value)) {
    for (const item of value) yield* walk(item);
  } else if (isNode(value)) {
    yield value;
    for (const child of Object.values(value)) yield* walk(child);
  }
}

const textOf = (value: unknown): string | null =>
  isNode(value) && value.type === 'StringLiteral' ? (value.value as string) : null;

const IMPORTS: ReadonlySet<string> = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
  'ImportExpression',
]);

/** What a node of the code imports, or null. Types are gone once the scene is built. */
function readImport(node: AstNode): string | null {
  if (IMPORTS.has(node.type)) {
    const isType = node.importKind === 'type' || node.exportKind === 'type';
    return isType ? null : textOf(node.source);
  }
  if (node.type !== 'CallExpression' || !isNode(node.callee)) return null;
  const isRequire = node.callee.type === 'Identifier' && node.callee.name === 'require';
  if (!isRequire && node.callee.type !== 'Import') return null;
  return textOf((node.arguments as unknown[])[0]);
}

/** Throws when the code can't be read. */
export function readScript(path: string, code: string): ScriptSource {
  const plugins: ParserPlugin[] = ['decorators-legacy'];
  if (/\.[cm]?tsx?$/.test(path)) plugins.push('typescript');
  if (path.endsWith('x')) plugins.push('jsx');
  const { program } = parse(code, { sourceType: 'module', errorRecovery: true, plugins });
  const source: ScriptSource = { imports: new Set(), named: new Set() };
  for (const node of walk(program)) {
    const imported = readImport(node);
    if (imported !== null) source.imports.add(imported);
    const text =
      node.type === 'TemplateElement'
        ? (node.value as { cooked?: string }).cooked
        : (textOf(node) ?? undefined);
    if (text && /^\/?assets\/.+\.\w+$/.test(text)) source.named.add(text.replace(/^\//, ''));
  }
  return source;
}

const ENDINGS = ['', '.ts', '.tsx', '.js', '.jsx', '.json', '/index.ts', '/index.tsx', '/index.js'];

/** The files that an import of `path` can mean, in the order a build looks for them. */
export function getImportCandidates(from: string, imported: string): string[] {
  const folder = from.split('/').slice(0, -1).join('/');
  const path = normalizePath(imported.startsWith('.') ? `${folder}/${imported}` : imported);
  const source = path.replace(/\.js(x?)$/, '.ts$1');
  return [...new Set([...ENDINGS.map(ending => `${path}${ending}`), source])];
}

/** The package that an import is from, or null for what every scene has. */
export function getPackageName(imported: string): string | null {
  if (imported.startsWith('~')) return null;
  const [first, second] = imported.split('/');
  return first.startsWith('@') && second ? `${first}/${second}` : first;
}
