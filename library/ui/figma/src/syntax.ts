import { parseSync, type ESTree } from 'rolldown/utils'

// The syntax tree the tooling reads comes from the oxc parser (ESTree, with the TypeScript and JSX nodes), which
// rolldown ships; `ESTree` names its node types. TypeScript 7 is the native compiler and has no stable in-process
// API: `typescript/unstable/ast` and `typescript/unstable/sync` may change in any release, so the tooling does not
// build on them. `rolldown/experimental`, which carries the same warning, is the one exception: the Preview cleanup
// guard takes its module resolver from there (`guard/preview-cleanup.ts` says why, and what holds it in place).
type SyntaxNode = ESTree.Node

type Dialect = {
  /** The language, when the file name must not select it. */
  lang?: 'tsx'
  /** `commonjs` reads the text as the body of a CommonJS module, where a top-level `return` is valid. */
  sourceType?: 'commonjs'
}

/**
 * Parses a source text. The file name selects the dialect (TypeScript, JSX) unless `dialect` names one. Syntax errors
 * are returned, never thrown; a text the parser cannot recover from yields an empty program.
 */
function parseSource(
  file: string,
  text: string,
  dialect?: Dialect
): { program: ESTree.Program; errors: string[] } {
  const { program, errors } = parseSync(file, text, dialect)
  return { program, errors: errors.map((error) => error.message) }
}

/**
 * The direct child nodes of a node. This walker is the one place that reads a node
 * without its type: a child is any field value, or array item, that is an object with a string `type`.
 */
function childNodes(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = []
  const isNode = (value: unknown): value is SyntaxNode =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  for (const value of Object.values(node as unknown as Record<string, unknown>))
    for (const item of Array.isArray(value) ? value : [value]) if (isNode(item)) children.push(item)
  return children
}

/** The text of a string literal or of a template literal without substitutions, else undefined. */
function stringValue(node: SyntaxNode | null | undefined): string | undefined {
  if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node?.type !== 'TemplateLiteral' || node.expressions.length) return undefined
  return node.quasis[0]?.value.cooked ?? undefined
}

export { childNodes, parseSource, stringValue }
export type { Dialect, SyntaxNode }
