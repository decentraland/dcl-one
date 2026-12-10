import type { ESTree } from 'rolldown/utils'
import { childNodes, parseSource, stringValue, type Dialect, type SyntaxNode } from '../syntax.js'

// The module specifiers a source file names, for a guard that refuses when a consumer may remain:
// - every import, re-export, import type and import assignment, and every `declare module` with a quoted name;
// - the string that opens the argument of an import(), of a call of anything named require (`require`,
//   `module.require`), and every string in the dependency list of a define() call;
// - every string a dynamic import can receive through a variable, a property or a namespace member written in the
//   same file. A variable is followed through its lexical scope, and a name a namespace exports is read bare in
//   every block of that namespace. A property or a namespace member is followed by its name alone, so two objects
//   that share a property name are both listed; a computed key (`{ [key]: … }`, `object[key]`) names every string
//   its expression can hold by the same rules.
// It reads the syntax tree only. It does not follow a value through a destructuring, a call, a class field or an
// enum member.
//
// What it refuses: a file the parser rejects throws, and the guard that called stops. A file is parsed as its name
// says; a `.js` or `.jsx` file is read again as a CommonJS module (a top-level `return`), and a `.js` file as
// TypeScript with JSX, before it is rejected. The one exception: a file that spells none of the words an import is
// written with is not parsed at all and names nothing, whether or not it would parse.

type Binding = { values: SyntaxNode[] }
type Scope = {
  parent?: Scope
  /** A `var` declared below belongs to the nearest scope that hoists. */
  hoists: boolean
  /** Of a namespace block: every block of that namespace in the same scope, this one included. */
  blocks?: Scope[]
  /** Of a namespace block: the names it exports, which the other blocks of the namespace read bare. */
  exported: Set<string>
  bindings: Map<string, Binding>
}
/** An object property or a member assignment whose key is computed from an expression. */
type Keyed = { key: SyntaxNode; binding: Binding }

const BLOCKS: ReadonlySet<string> = new Set([
  'BlockStatement',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'SwitchStatement'
])
// Every construct read below is spelled with one of these words, or with an escape in an identifier.
const SPELLED = /\b(?:import|require|from|module|define)\b|\\u/

/** The names a binding pattern declares. */
function patternNames(pattern: SyntaxNode | null | undefined): string[] {
  if (!pattern) return []
  if (pattern.type === 'Identifier') return [pattern.name]
  if (pattern.type === 'ObjectPattern')
    return pattern.properties.flatMap((property) =>
      patternNames(property.type === 'Property' ? property.value : property)
    )
  if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(patternNames)
  if (pattern.type === 'AssignmentPattern') return patternNames(pattern.left)
  if (pattern.type === 'RestElement') return patternNames(pattern.argument)
  if (pattern.type === 'TSParameterProperty') return patternNames(pattern.parameter)
  return []
}

/** The name a member access states itself: `object.name`, `object['name']`. */
function memberName(member: ESTree.MemberExpression): string | undefined {
  if (member.computed) return stringValue(member.property)
  return member.property.type === 'Identifier' ? member.property.name : undefined
}

/** The string literal a node is, or the one its text opens with (`'./a' + suffix`). */
function leadingString(expression: SyntaxNode | null | undefined): string | undefined {
  for (let current = expression; current;) {
    const value = stringValue(current)
    if (value !== undefined) return value
    current = childNodes(current).find((child) => child.start === expression!.start)
  }
  return undefined
}

/** The tree of a file, in the first dialect that parses: see the header for the order. */
function parse(file: string, text: string): ESTree.Program {
  const dialects: Dialect[] = [{}]
  if (/\.jsx?$/.test(file)) dialects.push({ sourceType: 'commonjs' })
  if (file.endsWith('.js')) dialects.push({ lang: 'tsx' }, { lang: 'tsx', sourceType: 'commonjs' })
  let refusal: string | undefined
  for (const dialect of dialects) {
    const { program, errors } = parseSource(file, text, dialect)
    if (!errors.length) return program
    refusal ??= errors[0]
  }
  throw new Error(`Cannot read the imports of ${file}: ${refusal}`)
}

function importSpecifiers(file: string, text: string): string[] {
  if (!SPELLED.test(text)) return []
  const program = parse(file, text)
  const found = new Set<string>()
  const add = (specifier: string | undefined) => {
    if (specifier !== undefined) found.add(specifier)
  }
  const root: Scope = { hoists: true, exported: new Set(), bindings: new Map() }
  const scopes = new Map<SyntaxNode, Scope>()
  // By name: the values of object properties, and the bindings a namespace declares.
  const properties = new Map<string, Binding[]>()
  const keyed: Keyed[] = []
  const namespaces = new Map<Scope, Map<string, Scope[]>>()
  const assigned: [SyntaxNode, SyntaxNode][] = []
  const dynamic: SyntaxNode[] = []
  const member = (name: string, binding: Binding) =>
    properties.set(name, [...(properties.get(name) ?? []), binding])
  const declare = (scope: Scope, name: string) => {
    const binding = scope.bindings.get(name) ?? { values: [] }
    if (!scope.bindings.has(name) && scope.blocks) member(name, binding)
    scope.bindings.set(name, binding)
    return binding
  }
  const declareAll = (scope: Scope, pattern: SyntaxNode | null | undefined) => {
    for (const name of patternNames(pattern)) declare(scope, name)
  }
  const called = (callee: SyntaxNode, name: string) =>
    (callee.type === 'Identifier' && callee.name === name) ||
    (callee.type === 'MemberExpression' && !callee.computed && callee.property.name === name)
  const strings = (current: SyntaxNode) => {
    add(stringValue(current))
    for (const child of childNodes(current)) strings(child)
  }
  const visit = (current: SyntaxNode, outer: Scope) => {
    let scope = outer
    const enter = (hoists: boolean): Scope =>
      (scope = { parent: outer, hoists, exported: new Set(), bindings: new Map() })
    if (
      current.type === 'FunctionDeclaration' ||
      current.type === 'FunctionExpression' ||
      current.type === 'ArrowFunctionExpression'
    ) {
      enter(true)
      for (const parameter of current.params) declareAll(scope, parameter)
      if (current.type !== 'ArrowFunctionExpression')
        declareAll(current.type === 'FunctionDeclaration' ? outer : scope, current.id)
    } else if (current.type === 'ClassDeclaration') declareAll(outer, current.id)
    else if (current.type === 'ClassExpression') declareAll(enter(false), current.id)
    else if (current.type === 'TSEnumDeclaration' || current.type === 'TSImportEqualsDeclaration')
      declareAll(outer, current.id)
    else if (current.type === 'TSModuleDeclaration') {
      declareAll(outer, current.id)
      add(stringValue(current.id))
      if (current.body) {
        // The blocks of one namespace are those declared in the same scope under the same written name.
        const name = text.slice(current.id.start, current.id.end)
        const declared = namespaces.get(outer) ?? new Map<string, Scope[]>()
        const blocks = declared.get(name) ?? []
        namespaces.set(outer, declared.set(name, blocks))
        const block: Scope = {
          parent: outer,
          hoists: true,
          blocks,
          exported: new Set(),
          bindings: new Map()
        }
        blocks.push(block)
        for (const child of childNodes(current.body)) visit(child, block)
      }
      return
    } else if (current.type === 'StaticBlock') enter(true)
    else if (BLOCKS.has(current.type)) enter(false)
    else if (current.type === 'CatchClause') declareAll(enter(false), current.param)
    else if (current.type === 'ImportDeclaration') {
      add(stringValue(current.source))
      for (const specifier of current.specifiers) declareAll(scope, specifier.local)
    } else if (current.type === 'ExportNamedDeclaration') {
      add(stringValue(current.source))
      const declaration = current.declaration
      if (outer.blocks && declaration) {
        const names =
          declaration.type === 'VariableDeclaration'
            ? declaration.declarations.flatMap((declarator) => patternNames(declarator.id))
            : patternNames(declaration.id)
        for (const name of names) outer.exported.add(name)
      }
    } else if (current.type === 'ExportAllDeclaration' || current.type === 'TSImportType')
      add(stringValue(current.source))
    else if (current.type === 'TSExternalModuleReference') add(stringValue(current.expression))
    else if (current.type === 'ImportExpression') {
      add(leadingString(current.source))
      dynamic.push(current.source)
    } else if (current.type === 'CallExpression' || current.type === 'NewExpression') {
      const [first, second] = current.arguments
      if (called(current.callee, 'require')) add(leadingString(first))
      if (called(current.callee, 'define')) {
        const list = stringValue(first) === undefined ? first : second
        if (list?.type === 'ArrayExpression') strings(list)
      }
    } else if (current.type === 'VariableDeclaration') {
      let target = scope
      if (current.kind === 'var') while (!target.hoists && target.parent) target = target.parent
      for (const declarator of current.declarations)
        for (const name of patternNames(declarator.id)) {
          const binding = declare(target, name)
          if (declarator.id.type === 'Identifier' && declarator.init)
            binding.values.push(declarator.init)
        }
    } else if (current.type === 'ObjectExpression') {
      for (const entry of current.properties)
        if (entry.type === 'Property' && entry.kind === 'init' && !entry.method) {
          const binding = { values: [entry.value] }
          const name =
            !entry.computed && entry.key.type === 'Identifier'
              ? entry.key.name
              : stringValue(entry.key)
          if (name !== undefined) member(name, binding)
          else if (entry.computed) keyed.push({ key: entry.key, binding })
        }
    } else if (current.type === 'AssignmentExpression' && current.operator === '=') {
      const left = current.left
      if (left.type === 'Identifier') assigned.push([left, current.right])
      else if (left.type === 'MemberExpression') {
        const binding = { values: [current.right] }
        const name = memberName(left)
        if (name !== undefined) member(name, binding)
        else if (left.computed) keyed.push({ key: left.property, binding })
      }
    } else if (current.type === 'Identifier') scopes.set(current, scope)
    for (const child of childNodes(current)) visit(child, scope)
  }
  visit(program, root)

  /** The bindings a bare name reads: the nearest scope that declares it, or the namespace blocks that export it. */
  const lookup = (identifier: SyntaxNode & { name: string }): Binding[] => {
    for (let scope = scopes.get(identifier); scope; scope = scope.parent) {
      const own = scope.bindings.get(identifier.name)
      if (own) return [own]
      const merged = (scope.blocks ?? []).flatMap((block) =>
        block.exported.has(identifier.name) ? [block.bindings.get(identifier.name)!] : []
      )
      if (merged.length) return merged
    }
    return []
  }
  for (const [identifier, value] of assigned)
    if (identifier.type === 'Identifier')
      for (const binding of lookup(identifier)) binding.values.push(value)
  const resolving = new Set<Keyed>()
  /** The bindings a property name reads: those written under the name, and those whose computed key can hold it. */
  const named = (name: string): Binding[] => [
    ...(properties.get(name) ?? []),
    ...keyed.flatMap((entry) => {
      if (resolving.has(entry)) return []
      resolving.add(entry)
      const names = values(entry.key, new Set())
      resolving.delete(entry)
      return names.includes(name) ? [entry.binding] : []
    })
  ]
  const bound = (expression: SyntaxNode, seen: ReadonlySet<Binding>): Binding[] => {
    if (expression.type === 'Identifier') return lookup(expression)
    if (expression.type !== 'MemberExpression') return []
    const name = memberName(expression)
    if (name !== undefined) return named(name)
    return expression.computed ? values(expression.property, seen).flatMap(named) : []
  }
  const values = (expression: SyntaxNode, seen: ReadonlySet<Binding>): string[] => {
    const specifier = stringValue(expression)
    if (specifier !== undefined) return [specifier]
    if (
      expression.type === 'ParenthesizedExpression' ||
      expression.type === 'TSAsExpression' ||
      expression.type === 'TSSatisfiesExpression' ||
      expression.type === 'TSTypeAssertion' ||
      expression.type === 'TSNonNullExpression' ||
      expression.type === 'ChainExpression'
    )
      return values(expression.expression, seen)
    return bound(expression, seen)
      .filter((binding) => !seen.has(binding))
      .flatMap((binding) => {
        const next = new Set([...seen, binding])
        return binding.values.flatMap((value) => values(value, next))
      })
  }
  for (const source of dynamic) values(source, new Set()).forEach(add)
  return [...found]
}

export { importSpecifiers }
