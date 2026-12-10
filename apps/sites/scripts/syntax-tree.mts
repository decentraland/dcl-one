/**
 * Syntax trees for the scripts that read TypeScript source without its types.
 *
 * These scripts parse with oxc, in-process. The compiler's own API (`typescript/unstable/sync`) gives a tree
 * only for a file of a project it has opened, from its child process, and every tree comes back through the
 * encoder that needs the workaround in `telemetry-catalog.mts`. Parsing with oxc keeps the scripts that need no
 * types independent of the compiler version. The tree is ESTree with the typescript-eslint node types; offsets
 * count UTF-16 units, like string indexes.
 */
import {
  parseSync,
  visitorKeys,
  type CallExpression,
  type Comment,
  type Declaration,
  type Node,
  type Program,
  type PropertyKey,
} from "oxc-parser";

/** A file that does not parse. The message starts with the file and, when the parser gives one, the line. */
export class ParseError extends Error {}

/**
 * Parses one file; its extension picks the dialect. A file that does not parse stops the script: a scan that
 * skipped a file must not report success.
 */
export function parseSource(file: string, text: string): { program: Program; comments: Comment[] } {
  const result = parseSync(file, text);
  const error = result.errors[0];
  if (error) {
    const at = error.labels[0]?.start;
    const where = at === undefined ? file : `${file}:${lineAt(text, at)}`;
    throw new ParseError(`${where}: ${error.message}`);
  }
  return result;
}

export function parseProgram(file: string, text: string): Program {
  return parseSource(file, text).program;
}

/** A file's text with each of its comments replaced by a space. */
export function codeWithoutComments(text: string, comments: readonly Comment[]): string {
  let out = "";
  let at = 0;
  for (const comment of comments) {
    out += text.slice(at, comment.start) + " ";
    at = comment.end;
  }
  return out + text.slice(at);
}

/**
 * Calls `visit` with each child of a node: field by field in the order oxc lists the fields of the node type,
 * and in source order within a field. That is source order for most nodes, but not for all: every quasi of a
 * template comes before its first expression. A node type oxc lists no fields for is an error: its children
 * would be skipped.
 */
export function forEachChild(node: Node, visit: (child: Node) => void): void {
  const keys = visitorKeys[node.type];
  if (!keys) throw new Error(`syntax-tree: no child fields are known for node type ${node.type}`);
  const fields = node as unknown as Record<string, Node | (Node | null)[] | null | undefined>;
  for (const key of keys) {
    const value = fields[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child) visit(child);
    } else if (value) {
      visit(value);
    }
  }
}

export function textOf(text: string, node: Node): string {
  return text.slice(node.start, node.end);
}

/** The 1-based line of an offset, with the line breaks the TypeScript scanner counts. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 0x2028 || c === 0x2029 || (c === 13 && text.charCodeAt(i + 1) !== 10)) line++;
  }
  return line;
}

/** The name a property is declared with: an identifier or a string literal. Null for any other key. */
export function propertyName(property: { key: PropertyKey; computed: boolean }): string | null {
  const { key } = property;
  if (property.computed) return null;
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

/** The value of a string literal or of a template with no substitution. Null for any other node. */
export function stringValue(node: Node): string | null {
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : null;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]!.value.cooked ?? "";
  return null;
}

/** The name a member access reads with a plain `.name`. Null for a computed or private name and for any other node. */
export function memberName(node: Node): string | null {
  if (node.type !== "MemberExpression" || node.computed) return null;
  return node.property.type === "Identifier" ? node.property.name : null;
}

/** The method a call names with a plain `.name`. Null for any other callee. */
export function calledMethod(call: CallExpression): string | null {
  return memberName(call.callee);
}

/** The declaration a top-level statement makes, exported by name or not. Any other statement is returned as it is. */
export function declarationOf(statement: Program["body"][number]): Program["body"][number] | Declaration | null {
  return statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
}
