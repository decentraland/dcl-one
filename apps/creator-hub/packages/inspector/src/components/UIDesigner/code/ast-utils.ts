interface AstLike {
  type: string;
  [k: string]: any;
}

export function unparen<T extends AstLike>(node: T): T {
  let n: AstLike = node;
  while (n && n.type === 'ParenthesizedExpression') n = n.expression;
  return n as T;
}

export function keyName(key: AstLike): string {
  return key.type === 'Identifier' ? key.name : String(key.value);
}
