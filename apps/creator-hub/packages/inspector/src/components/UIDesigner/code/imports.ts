import { usesOfName } from './identifiers';

interface AstNode {
  type: string;
  start: number;
  end: number;
  [k: string]: any;
}

export interface NamedImport {
  from: string;
  specifiers: { imported: string; local: string }[];
}

/** Collect the named imports of a parsed module; default and namespace imports are skipped. */
export function collectNamedImports(program: AstNode | undefined): NamedImport[] {
  const out: NamedImport[] = [];
  for (const stmt of (program?.body ?? []) as AstNode[]) {
    if (stmt.type !== 'ImportDeclaration') continue;
    const from = stmt.source?.value;
    if (typeof from !== 'string') continue;
    const specifiers: { imported: string; local: string }[] = [];
    for (const s of (stmt.specifiers ?? []) as AstNode[]) {
      if (s.type !== 'ImportSpecifier') continue;
      const imported = s.imported?.name ?? s.imported?.value;
      const local = s.local?.name;
      if (typeof imported === 'string' && typeof local === 'string')
        specifiers.push({ imported, local });
    }
    if (specifiers.length) out.push({ from, specifiers });
  }
  return out;
}

const EXT = /\.[tj]sx?$/;

/** Resolve a relative import specifier from `activeFilename` to the ordered list of scene-relative file paths to probe; null for a bare/package specifier. */
export function resolveModuleCandidates(activeFilename: string, spec: string): string[] | null {
  if (!spec.startsWith('.')) return null;
  const stack = activeFilename.split('/').slice(0, -1);
  for (const part of spec.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  const base = stack.join('/');
  if (!base) return null;
  if (EXT.test(base)) return [base];
  return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`];
}

/** Whether the parsed module at `filename` has an import that resolves to the scene file `target`. */
export function importsFile(
  program: AstNode | undefined,
  filename: string,
  target: string,
): boolean {
  return ((program?.body ?? []) as AstNode[]).some(
    stmt =>
      stmt.type === 'ImportDeclaration' &&
      typeof stmt.source?.value === 'string' &&
      (resolveModuleCandidates(filename, stmt.source.value)?.includes(target) ?? false),
  );
}

/**
 * The relative modules whose components this one may render: each it re-exports from, and each it
 * imports a capitalized name (or a whole namespace) from and uses it. An import of a lowercase
 * name, such as another file's `state`, renders nothing.
 */
export function componentModules(program: AstNode | undefined): string[] {
  const out: string[] = [];
  for (const stmt of (program?.body ?? []) as AstNode[]) {
    const from = stmt.source?.value;
    if (typeof from !== 'string' || !from.startsWith('.')) continue;
    const renders =
      stmt.type !== 'ImportDeclaration' ||
      (stmt.importKind !== 'type' &&
        ((stmt.specifiers ?? []) as AstNode[]).some(s => {
          const local = String(s.local?.name);
          const component = s.type === 'ImportNamespaceSpecifier' || /^[A-Z]/.test(local);
          return component && s.importKind !== 'type' && usesOfName(program, local).length > 0;
        }));
    if (renders) out.push(from);
  }
  return out;
}

/** The relative import specifier that reaches the scene file `to` from the scene file `from`, without its extension: the inverse of `resolveModuleCandidates`. */
export function relativeImport(from: string, to: string): string {
  const fromDir = from.split('/').slice(0, -1);
  const target = to.replace(EXT, '').split('/');
  let shared = 0;
  while (
    shared < fromDir.length &&
    shared < target.length - 1 &&
    fromDir[shared] === target[shared]
  )
    shared++;
  const up = fromDir.length - shared;
  const down = target.slice(shared).join('/');
  return up === 0 ? `./${down}` : `${'../'.repeat(up)}${down}`;
}
