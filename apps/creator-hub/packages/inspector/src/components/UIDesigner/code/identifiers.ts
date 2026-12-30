import type { Edit } from './emit-adapter';

interface AstNode {
  type: string;
  start: number;
  end: number;
  [k: string]: any;
}

export interface NameUse {
  node: AstNode;
  /** The name of a JSX element, as in `<Name />`. */
  jsx: boolean;
  /** Set where the name doubles as a key, `{ name }` or `export { name }`: renaming only the variable has to spell the key out. */
  shorthand?: 'property' | 'export';
}

/** What a name can stand for. One name can be a value, a type and a namespace at once, each declared in another place. */
type Meaning = 'value' | 'type' | 'namespace';

/** Every place outside the imports where `name` stands for a variable, a type or an element, not for a property key or a member of an enum or a namespace. The scopes of functions are not told apart. */
export function usesOfName(program: AstNode | undefined, name: string): NameUse[] {
  const out: NameUse[] = [];
  // What `name` stands for in the namespace being visited, where that is the namespace's own.
  let own: ReadonlySet<Meaning> = new Set();
  const visit = (node: any, shorthand?: NameUse['shorthand'], meaning: Meaning = 'value'): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    switch (node.type) {
      case 'ImportDeclaration':
        return;
      case 'Identifier':
        if (node.name === name && !own.has(meaning)) out.push({ node, jsx: false, shorthand });
        visit(node.typeAnnotation);
        return;
      case 'JSXOpeningElement':
      case 'JSXClosingElement': {
        let tag = node.name;
        while (tag?.type === 'JSXMemberExpression') tag = tag.object;
        if (tag?.type === 'JSXIdentifier' && tag.name === name && !own.has('value')) {
          out.push({ node: tag, jsx: true });
        }
        visit(node.typeArguments);
        visit(node.attributes);
        return;
      }
      case 'ExportNamedDeclaration':
        if (node.source) return;
        break;
      case 'ExportSpecifier':
        visit(node.local, node.local?.start === node.exported?.start ? 'export' : undefined);
        return;
      case 'MemberExpression':
        visit(node.object);
        if (node.computed) visit(node.property);
        return;
      case 'TSQualifiedName':
        visit(node.left, undefined, meaning);
        return;
      case 'TSTypeReference':
        visit(
          node.typeName,
          undefined,
          node.typeName?.type === 'TSQualifiedName' ? 'namespace' : 'type',
        );
        visit(node.typeArguments);
        return;
      case 'TSInterfaceHeritage':
      case 'TSClassImplements':
        visit(node.expression, undefined, 'type');
        visit(node.typeArguments);
        return;
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration':
        visit(node.id, undefined, 'type');
        visit(node.typeParameters);
        visit(node.extends);
        visit(node.body);
        visit(node.typeAnnotation);
        return;
      case 'TSImportType':
        // `import('./x').Name` is a name of the other module.
        visit(node.typeArguments);
        return;
      case 'TSEnumDeclaration': {
        visit(node.id);
        const members = (node.body?.members ?? node.members ?? []) as AstNode[];
        // Inside an enum, the name of one of its members is that member.
        if (members.some(m => (m.id?.name ?? m.id?.value) === name)) return;
        for (const m of members) visit(m.initializer);
        return;
      }
      case 'TSModuleDeclaration':
        visit(node.id, undefined, 'namespace');
        {
          const outer = own;
          own = new Set([...outer, ...meaningsIn(node.body, name)]);
          visit(node.body);
          own = outer;
        }
        return;
      case 'Property':
        if (node.shorthand) {
          // `{ name = 1 }` in a pattern wraps the name in its default.
          const value = node.value;
          if (value?.type === 'AssignmentPattern') {
            visit(value.left, 'property');
            visit(value.right);
          } else visit(value, 'property');
          return;
        }
        break;
    }
    for (const key in node) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (key === 'key' && !node.computed) continue;
      visit(node[key]);
    }
  };
  visit(program?.body);
  return out;
}

/** Where the name itself stands. The parser ends an identifier after its type, as in `name?: string`. */
export function spanOfName(node: AstNode): { start: number; end: number } {
  return { start: node.start, end: node.start + (node.name as string).length };
}

/** Give the module's own `name` another one everywhere, its declaration and exports included. */
export function renameOwnName(program: AstNode | undefined, name: string, next: string): Edit[] {
  return usesOfName(program, name).map(({ node, shorthand }) => ({
    ...spanOfName(node),
    text: shorthand === 'property' ? `${name}: ${next}` : next,
  }));
}

/** Whether an import of the module binds `name`, type-only imports included. */
export function importsName(program: AstNode | undefined, name: string): boolean {
  return ((program?.body ?? []) as AstNode[]).some(
    s =>
      s.type === 'ImportDeclaration' &&
      ((s.specifiers ?? []) as AstNode[]).some(spec => spec.local?.name === name),
  );
}

/** Whether the module itself binds `name` to a value: imports it, or declares it at the top level. */
export function bindsName(program: AstNode | undefined, name: string): boolean {
  return ((program?.body ?? []) as AstNode[]).some(stmt => {
    if (stmt.type === 'ImportDeclaration') {
      return (
        stmt.importKind !== 'type' &&
        ((stmt.specifiers ?? []) as AstNode[]).some(
          s => s.importKind !== 'type' && s.local?.name === name,
        )
      );
    }
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
    return (
      decl?.type === 'VariableDeclaration' &&
      ((decl.declarations ?? []) as AstNode[]).some(d => d.id?.name === name)
    );
  });
}

/** Whether a declaration's pattern, such as `name` or `{ name = 1, ...rest }`, binds `name`. */
function patternBinds(pattern: AstNode | null | undefined, name: string): boolean {
  switch (pattern?.type) {
    case 'Identifier':
      return pattern.name === name;
    case 'ObjectPattern':
      return (pattern.properties as AstNode[]).some(p => patternBinds(p.value ?? p.argument, name));
    case 'ArrayPattern':
      return (pattern.elements as (AstNode | null)[]).some(e => patternBinds(e, name));
    case 'AssignmentPattern':
      return patternBinds(pattern.left, name);
    case 'RestElement':
      return patternBinds(pattern.argument, name);
    default:
      return false;
  }
}

const NAMED_DECLARATIONS = new Set([
  'FunctionDeclaration',
  'ClassDeclaration',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSEnumDeclaration',
  'TSModuleDeclaration',
  'TSImportEqualsDeclaration',
]);

function declarationBinds(node: AstNode | null | undefined, name: string): boolean {
  if (!node) return false;
  if (node.type === 'VariableDeclaration') {
    return (node.declarations as AstNode[]).some(d => patternBinds(d.id, name));
  }
  return NAMED_DECLARATIONS.has(node.type) && node.id?.name === name;
}

const MEANINGS: Record<string, Meaning[]> = {
  TSInterfaceDeclaration: ['type'],
  TSTypeAliasDeclaration: ['type'],
  VariableDeclaration: ['value'],
  FunctionDeclaration: ['value'],
  ClassDeclaration: ['value', 'type'],
  TSModuleDeclaration: ['value', 'namespace'],
};

/** What `name` stands for by the declarations of a namespace's own body. `namespace A.B` nests the declaration of `B` in `A`. */
function meaningsIn(body: AstNode | null | undefined, name: string): Meaning[] {
  const all: Meaning[] = ['value', 'type', 'namespace'];
  if (!body) return [];
  const nested = body.type === 'TSModuleDeclaration';
  if (!nested && importsName(body, name)) return all;
  const stmts = nested ? [body] : (body.body as AstNode[]);
  return stmts.flatMap(stmt => {
    const decl = stmt.type.startsWith('Export') && stmt.declaration ? stmt.declaration : stmt;
    return declarationBinds(decl, name) ? (MEANINGS[decl.type] ?? all) : [];
  });
}

/** Whether the module imports or declares `name` at its top level, as a value or a type. */
export function isModuleName(program: AstNode | undefined, name: string): boolean {
  return (
    importsName(program, name) ||
    ((program?.body ?? []) as AstNode[]).some(stmt =>
      declarationBinds(
        stmt.type.startsWith('Export') && stmt.declaration ? stmt.declaration : stmt,
        name,
      ),
    )
  );
}

/** Whether the module exports something as `name`, wherever it comes from. */
export function exportsName(program: AstNode | undefined, name: string): boolean {
  const isName = (n: AstNode | null | undefined) => (n?.name ?? n?.value) === name;
  return ((program?.body ?? []) as AstNode[]).some(
    stmt =>
      (stmt.type === 'ExportAllDeclaration' && isName(stmt.exported)) ||
      (stmt.type === 'ExportNamedDeclaration' &&
        ((stmt.specifiers ?? []) as AstNode[]).some(s => isName(s.exported))),
  );
}

/** Whether something inside `node` declares `name` for itself: a local, or a parameter at any depth. */
export function declaresInside(node: any, name: string): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(n => declaresInside(n, name));
  if (declarationBinds(node, name)) return true;
  if (Array.isArray(node.params) && node.params.some((p: AstNode) => patternBinds(p, name))) {
    return true;
  }
  if (node.type === 'CatchClause' && patternBinds(node.param, name)) return true;
  return Object.keys(node).some(key => declaresInside(node[key], name));
}

/** Whether `name` already means something in the module, at any depth. A `<Name />` alone says nothing: it needs an import or a declaration to mean anything. */
export function isNameTaken(program: AstNode | undefined, name: string): boolean {
  return (
    importsName(program, name) ||
    usesOfName(program, name).some(u => !u.jsx) ||
    declaresInside(program?.body, name)
  );
}
