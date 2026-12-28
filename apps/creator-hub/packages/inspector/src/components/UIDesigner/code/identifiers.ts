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

/** Every place outside the imports where `name` stands for a variable, a type or an element, not for a property key. Scopes are not told apart. */
export function usesOfName(program: AstNode | undefined, name: string): NameUse[] {
  const out: NameUse[] = [];
  const visit = (node: any, shorthand?: NameUse['shorthand']): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    switch (node.type) {
      case 'ImportDeclaration':
        return;
      case 'Identifier':
        if (node.name === name) out.push({ node, jsx: false, shorthand });
        visit(node.typeAnnotation);
        return;
      case 'JSXOpeningElement':
      case 'JSXClosingElement': {
        let tag = node.name;
        while (tag?.type === 'JSXMemberExpression') tag = tag.object;
        if (tag?.type === 'JSXIdentifier' && tag.name === name) out.push({ node: tag, jsx: true });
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

/** Whether `name` already means something in the module, at any depth. A `<Name />` alone says nothing: it needs an import or a declaration to mean anything. */
export function isNameTaken(program: AstNode | undefined, name: string): boolean {
  return importsName(program, name) || usesOfName(program, name).some(u => !u.jsx);
}
