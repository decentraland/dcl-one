import type { Edit } from './emit-adapter';
import { isNameTaken, usesOfName } from './identifiers';

interface AstNode {
  type: string;
  start: number;
  end: number;
  [k: string]: any;
}

function jsxName(el: AstNode): string | null {
  const n = el.openingElement?.name ?? el.name;
  return n?.type === 'JSXIdentifier' && typeof n.name === 'string' ? n.name : null;
}

/** Walk a program's JSX and collect the names of referenced elements that are in `known` (other roots). */
export function collectComponentRefNames(
  program: AstNode | undefined,
  known: Set<string>,
): string[] {
  const found = new Set<string>();
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (node.type === 'JSXElement') {
      const name = jsxName(node);
      if (name && known.has(name)) found.add(name);
    }
    for (const key in node) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      visit(node[key]);
    }
  };
  visit(node_body(program));
  return [...found];
}

function node_body(program: AstNode | undefined): unknown {
  return program?.body ?? program;
}

function specifierBasename(spec: string): string {
  const last = spec.split('/').pop() ?? spec;
  return last.replace(/\.[tj]sx?$/, '');
}

/** Whether a parsed module references root `name`: imports it by name (even unused) or renders `<Name />`. */
export function referencesRoot(program: AstNode | undefined, name: string): boolean {
  for (const stmt of (program?.body ?? []) as AstNode[]) {
    if (stmt.type !== 'ImportDeclaration') continue;
    const from = stmt.source?.value;
    if (typeof from === 'string' && from.startsWith('.') && specifierBasename(from) === name)
      return true;
    for (const s of (stmt.specifiers ?? []) as AstNode[]) {
      if (s.type === 'ImportSpecifier' && (s.imported?.name ?? s.imported?.value) === name)
        return true;
    }
  }
  return collectComponentRefNames(program, new Set([name])).length > 0;
}

/**
 * Span edits that retarget every reference to root `oldName` in a referrer file onto `newName`:
 * the import source, the specifier and, for an unaliased import, the `<Name />` elements. A file
 * that also uses the name as a value (`setUiRenderer(Hud)`), or uses `newName` for something of
 * its own, keeps its name for the root: `import { New as Old }`.
 */
export function renameComponentRefEdits(
  program: AstNode | undefined,
  oldName: string,
  newName: string,
): Edit[] {
  const edits: Edit[] = [];
  const uses = usesOfName(program, oldName);
  const keepsName = uses.some(u => !u.jsx) || isNameTaken(program, newName);

  for (const stmt of (program?.body ?? []) as AstNode[]) {
    if (stmt.type !== 'ImportDeclaration') continue;
    const source = stmt.source;
    const from = source?.value;
    const fromMatches =
      typeof from === 'string' && from.startsWith('.') && specifierBasename(from) === oldName;
    if (fromMatches) {
      const lastSlash = from.lastIndexOf('/');
      const ext = (from.split('/').pop() ?? '').match(/\.[tj]sx?$/)?.[0] ?? '';
      const inner = `${from.slice(0, lastSlash + 1)}${newName}${ext}`;
      edits.push({ start: source.start + 1, end: source.end - 1, text: inner });
    }
    for (const s of (stmt.specifiers ?? []) as AstNode[]) {
      if (s.type !== 'ImportSpecifier') continue;
      const imported = s.imported;
      if ((imported?.name ?? imported?.value) !== oldName) continue;
      if (!fromMatches) continue;
      const aliased = s.local?.start !== imported.start;
      const text = keepsName && !aliased ? `${newName} as ${oldName}` : newName;
      edits.push({ start: imported.start, end: imported.end, text });
      if (aliased || keepsName) continue;
      edits.push(...uses.map(u => ({ start: u.node.start, end: u.node.end, text: newName })));
    }
  }

  return edits;
}
