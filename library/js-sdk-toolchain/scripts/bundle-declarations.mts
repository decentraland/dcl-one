// Declaration rollups: one .d.ts file that holds every declaration an entry point exports.
//
// The entry and each module it reaches are parsed with oxc-parser. No type checker takes part in the analysis:
// a name is followed through imports and re-exports to the statement that declares it, and the text of that
// statement is copied. A declaration of a package that is not in the inline list stays an import.
//
// One analysis gives every file. A TSDoc release tag (@internal, @alpha, @beta, @public) on a declaration or
// on a member selects the files that keep it; no tag means @public. Lines end with a line feed.
//
// The analysis also gives the list of the exported names with their release tags. The command compares it with
// the tracked file etc/playground-assets.names.txt, so a change to the public names is a change to that file.
// It fails when the lists differ, when two declarations have one name, or when a rollup uses a declaration that
// the entry does not export. With UPDATE_SNAPSHOTS set it writes the list first.
//
// The written rollups are then type-checked with the TypeScript of this workspace (tsc --noEmit --strict). A
// release tag removes a declaration from a rollup without a look at who names it, so a @public declaration that
// names an @alpha one leaves a name with no declaration in the public rollup: the compiler reports it, and the
// command fails.
//
//   node scripts/bundle-declarations.mts <package folder>
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { parseSync } from 'oxc-parser'

export type ReleaseTag = 'internal' | 'alpha' | 'beta' | 'public'

const RANK: Record<ReleaseTag, number> = { internal: 0, alpha: 1, beta: 2, public: 3 }

/** The rollups of @dcl/playground-assets: the file and the lowest release tag that it keeps. */
export const PLAYGROUND_ROLLUPS: Record<string, ReleaseTag> = {
  'dist/index.bundled.d.ts': 'public',
  'dist/beta.d.ts': 'beta',
  'dist/alpha.d.ts': 'alpha',
  'dist/playground-assets.d.ts': 'internal'
}
export const PLAYGROUND_INLINE = ['@dcl/sdk', '@dcl/ecs-math', '@dcl/react-ecs', '@dcl/ecs']
/** The tracked list of the names that @dcl/playground-assets exports. */
export const PLAYGROUND_NAMES = 'etc/playground-assets.names.txt'

type Node = { type: string; start: number; end: number; [key: string]: any }

/** A change to the text of a piece: the final name of a symbol, or the removal of a tagged member. */
type Edit = { start: number; end: number; sym?: Sym; trim?: ReleaseTag; member?: string }

/** One statement that declares a symbol. An overloaded function or a merged declaration has many. */
type Piece = {
  module: Module
  doc: string
  tag: ReleaseTag | undefined
  node: Node
  head: string
  start: number
  end: number
  tail: string
  edits: Edit[]
}

type Sym = {
  kind: 'local' | 'external' | 'namespace'
  /** The name in the module that declares it; for an import that stays, the name the importing module gave it. */
  name: string
  pieces: Piece[]
  /** namespace: the module whose exports are the members. */
  module?: Module
  members?: Map<string, Sym>
  /** external: the module specifier and the imported name ('*' and 'default' included). */
  from?: string
  imported?: string
  /** The names the entry exports it with. */
  exports: string[]
  inline: boolean
  final: string
}

type Binding = { local: string } | { from: string; name: string }

type Module = {
  file: string
  text: string
  docs: Node[]
  locals: Map<string, Sym>
  imports: Map<string, { from: string; name: string }>
  exports: Map<string, Binding>
  stars: string[]
}

const DECLARATIONS = new Set([
  'TSDeclareFunction',
  'FunctionDeclaration',
  'ClassDeclaration',
  'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration',
  'TSEnumDeclaration',
  'TSModuleDeclaration',
  'TSImportEqualsDeclaration'
])

/** The lists whose elements can have a release tag of their own. */
const MEMBER_LISTS: Record<string, string> = {
  TSInterfaceBody: 'body',
  ClassBody: 'body',
  TSTypeLiteral: 'members',
  TSEnumBody: 'members',
  TSModuleBlock: 'body'
}

const VALUE_EXPRESSIONS = new Set(['BinaryExpression', 'UnaryExpression', 'LogicalExpression', 'TemplateLiteral'])

const newSym = (kind: Sym['kind'], name: string): Sym => ({
  kind,
  name,
  pieces: [],
  exports: [],
  inline: false,
  final: name
})

const nameOf = (node: Node): string => node.name ?? node.value

/** The release tag of a comment. When a comment has more than one, the most public one is the tag. */
export function releaseTag(doc: string): ReleaseTag | undefined {
  if (!doc.includes('@')) return undefined
  const found = new Set(Array.from(doc.matchAll(/(?<![\w`{@])@(public|beta|alpha|internal)\b/g), (match) => match[1]))
  return (['public', 'beta', 'alpha', 'internal'] as const).find((tag) => found.has(tag))
}

/**
 * The TSDoc comments that end where the statement at `start` begins, with only white space between them.
 * The last one holds the release tag.
 */
function leadingDocs(module: Module, start: number): { start: number; text: string; tag?: ReleaseTag } | undefined {
  const { docs, text } = module
  let low = 0
  let high = docs.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (docs[middle].end <= start) low = middle + 1
    else high = middle
  }
  const blank = (from: number, to: number) => {
    for (let index = from; index < to; index++) if (text.charCodeAt(index) > 32) return false
    return true
  }
  const last = docs[low - 1]
  if (!last || !blank(last.end, start)) return undefined
  let first = low - 1
  while (first > 0 && blank(docs[first - 1].end, docs[first].start)) first--
  return {
    start: docs[first].start,
    text: text.slice(docs[first].start, last.end),
    tag: releaseTag(text.slice(last.start, last.end))
  }
}

function parseModule(file: string): Module {
  const text = readFileSync(file, 'utf8')
  const { program, comments, errors } = parseSync(file, text, { lang: 'dts' })
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`)
  const module: Module = {
    file,
    text,
    docs: comments.filter((comment) => comment.type === 'Block' && comment.value.startsWith('*')),
    locals: new Map(),
    imports: new Map(),
    exports: new Map(),
    stars: []
  }
  for (const statement of program.body as Node[]) addStatement(module, statement)
  return module
}

function addStatement(module: Module, statement: Node) {
  switch (statement.type) {
    case 'ImportDeclaration':
      for (const specifier of statement.specifiers ?? []) {
        const name =
          specifier.type === 'ImportSpecifier'
            ? nameOf(specifier.imported)
            : specifier.type === 'ImportDefaultSpecifier'
              ? 'default'
              : '*'
        module.imports.set(specifier.local.name, { from: statement.source.value, name })
      }
      return
    case 'ExportAllDeclaration':
      if (statement.exported)
        module.exports.set(nameOf(statement.exported), { from: statement.source.value, name: '*' })
      else module.stars.push(statement.source.value)
      return
    case 'ExportNamedDeclaration':
      if (statement.declaration) return addDeclaration(module, statement.declaration, statement, true)
      for (const specifier of statement.specifiers) {
        const local = nameOf(specifier.local)
        module.exports.set(
          nameOf(specifier.exported),
          statement.source ? { from: statement.source.value, name: local } : { local }
        )
      }
      return
    case 'ExportDefaultDeclaration':
    case 'TSExportAssignment': {
      const target: Node = statement.declaration ?? statement.expression
      if (target.type !== 'Identifier') {
        if (!target.id) throw new Error(`${module.file}: a default export without a name is not supported`)
        addDeclaration(module, target, statement, false)
      }
      module.exports.set('default', { local: (target.id ?? target).name })
      return
    }
    default:
      addDeclaration(module, statement, statement, false)
  }
}

function addDeclaration(module: Module, declaration: Node, statement: Node, exported: boolean) {
  const docs = leadingDocs(module, statement.start)
  const doc = docs?.text ?? ''
  const tag = docs?.tag
  const add = (id: Node, piece: Pick<Piece, 'node' | 'head' | 'start' | 'end' | 'tail'>) => {
    let sym = module.locals.get(id.name)
    if (!sym) module.locals.set(id.name, (sym = newSym('local', id.name)))
    const own = { start: id.start, end: id.start + id.name.length, sym }
    sym.pieces.push({ module, doc, tag, edits: [own], ...piece })
    if (exported) module.exports.set(id.name, { local: id.name })
  }
  if (declaration.type === 'VariableDeclaration') {
    // One statement can declare many variables: each one is a piece.
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== 'Identifier') throw new Error(`${module.file}: a binding pattern is not supported`)
      add(declarator.id, {
        node: declarator,
        head: declaration.kind + ' ',
        start: declarator.start,
        end: declarator.end,
        tail: ';'
      })
    }
  } else if (
    DECLARATIONS.has(declaration.type) &&
    declaration.id?.type === 'Identifier' &&
    declaration.kind !== 'global'
  ) {
    const modifier = /^declare\s+/.exec(module.text.slice(declaration.start, declaration.start + 16))
    const start = declaration.start + (modifier ? modifier[0].length : 0)
    add(declaration.id, { node: declaration, head: '', start, end: declaration.end, tail: '' })
  }
}

/** The names that the body of a namespace declares: they hide the names of the module. */
function namespaceNames(node: Node, into: Set<string>) {
  for (const statement of (node.body?.body ?? []) as Node[]) {
    const declaration: Node = statement.declaration ?? statement
    if (declaration.type === 'VariableDeclaration') {
      for (const declarator of declaration.declarations) if (declarator.id.name) into.add(declarator.id.name)
    } else if (declaration.id?.name) into.add(declaration.id.name)
  }
}

/** Where an identifier names a declaration: in a type, or in a value or namespace position. */
function referenceKind(parent: Node, key: string): 'type' | 'value' | undefined {
  switch (parent.type) {
    case 'TSTypeReference':
      return key === 'typeName' ? 'type' : undefined
    case 'TSInterfaceHeritage':
    case 'TSClassImplements':
      return key === 'expression' ? 'type' : undefined
    case 'TSQualifiedName':
      return key === 'left' ? 'value' : undefined
    case 'MemberExpression':
      return key === 'object' || parent.computed ? 'value' : undefined
    case 'TSTypeQuery':
      return key === 'exprName' ? 'value' : undefined
    case 'ClassDeclaration':
      return key === 'superClass' ? 'value' : undefined
    case 'TSEnumMember':
      return key === 'initializer' ? 'value' : undefined
    case 'VariableDeclarator':
      return key === 'init' ? 'value' : undefined
    case 'TSImportEqualsDeclaration':
      return key === 'moduleReference' ? 'value' : undefined
    case 'ExportSpecifier':
      return key === 'local' ? 'value' : undefined
    default:
      if (VALUE_EXPRESSIONS.has(parent.type)) return 'value'
      return key === 'key' && parent.computed ? 'value' : undefined
  }
}

function memberName(module: Module, node: Node): string {
  const declaration: Node = node.declaration ?? node
  const id: Node | undefined = declaration.declarations?.[0].id ?? declaration.id ?? declaration.key
  return (
    id?.name ??
    id?.value ??
    module.text
      .slice(node.start, node.end)
      .split(/[\n(:;]/)[0]
      .trim()
  )
}

export type Bundle = {
  /** The text of the rollup that keeps the declarations of this release tag and of the more public ones. */
  render(kind: ReleaseTag): string
  /** Inlined declarations that an exported declaration uses and that the entry does not export. */
  unexported: string[]
  /**
   * One line for each name the entry exports, sorted: the name and the release tag of its declaration, which
   * is the lowest rollup that exports it. A name of an `export *` from a package that stays an import is not listed.
   */
  names: string
  /** The number of module files read. */
  modules: number
}

export function bundleDeclarations(entryFile: string, inline: readonly string[]): Bundle {
  const modules = new Map<string, Module>()
  const resolutions = new Map<string, Module | string>()
  const externals = new Map<string, Sym>()
  const namespaces = new Map<Module, Sym>()
  const resolvedExports = new Map<string, Sym>()
  const reached = new Set<Sym>()
  const queue: Sym[] = []

  const load = (path: string): Module => {
    const file = realpathSync(path)
    let module = modules.get(file)
    if (!module) modules.set(file, (module = parseModule(file)))
    return module
  }

  const declarationFile = (base: string): string | undefined =>
    [base + '.d.ts', join(base, 'index.d.ts'), base.replace(/\.[cm]?js$/, '.d.ts'), base].find(
      (file) => file.endsWith('.d.ts') && existsSync(file)
    )

  /** A module of the bundle, or the specifier of a module that stays an import. */
  function resolveModule(from: Module, specifier: string): Module | string {
    const folder = dirname(from.file)
    const key = folder + '\0' + specifier
    let found = resolutions.get(key)
    if (found) return found
    let file: string | undefined
    if (specifier.startsWith('.')) {
      file = declarationFile(resolve(folder, specifier))
    } else {
      const parts = specifier.split('/')
      const name = parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
      if (!inline.includes(name)) {
        resolutions.set(key, specifier)
        return specifier
      }
      const subpath = specifier.slice(name.length + 1)
      for (let up = folder; !file; up = dirname(up)) {
        const root = join(up, 'node_modules', name)
        if (existsSync(root)) {
          const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
          file = subpath
            ? declarationFile(join(root, subpath))
            : declarationFile(join(root, manifest.types ?? manifest.typings ?? 'index.d.ts'))
          break
        }
        if (up === dirname(up)) break
      }
    }
    if (!file) throw new Error(`${from.file}: no declaration file for "${specifier}"`)
    found = load(file)
    resolutions.set(key, found)
    return found
  }

  function namespaceOf(module: Module, alias: string): Sym {
    let sym = namespaces.get(module)
    if (!sym) {
      sym = newSym('namespace', alias)
      sym.module = module
      namespaces.set(module, sym)
    }
    return sym
  }

  function fromModule(module: Module, specifier: string, name: string, alias: string, path: Set<string>) {
    const target = resolveModule(module, specifier)
    if (typeof target === 'string') {
      const key = target + '\0' + name
      let sym = externals.get(key)
      if (!sym) {
        sym = newSym('external', name === '*' || name === 'default' ? alias : name)
        sym.from = target
        sym.imported = name
        externals.set(key, sym)
      }
      return sym
    }
    if (name === '*') return namespaceOf(target, alias)
    const sym = resolveExport(target, name, path)
    if (!sym) throw new Error(`${module.file}: "${specifier}" does not export ${name}`)
    return sym
  }

  /** The symbol that a name of the module scope stands for; undefined for a global name. */
  function lookup(module: Module, name: string, path = new Set<string>()): Sym | undefined {
    const local = module.locals.get(name)
    if (local) return local
    const imported = module.imports.get(name)
    return imported && fromModule(module, imported.from, imported.name, name, path)
  }

  /** As the compiler does: a name that two `export *` give to two declarations is not exported. */
  function resolveExport(module: Module, name: string, path = new Set<string>()): Sym | undefined {
    const key = module.file + '\0' + name
    const known = resolvedExports.get(key)
    if (known || path.has(key)) return known
    path.add(key)
    let found: Sym | undefined
    const binding = module.exports.get(name)
    if (binding) {
      found =
        'local' in binding
          ? lookup(module, binding.local, path)
          : fromModule(module, binding.from, binding.name, name, path)
    } else if (name !== 'default') {
      for (const specifier of module.stars) {
        const target = resolveModule(module, specifier)
        if (typeof target === 'string') continue
        const sym = resolveExport(target, name, path)
        if (sym && found && sym !== found) {
          found = undefined
          break
        }
        found ??= sym
      }
    }
    path.delete(key)
    if (found) resolvedExports.set(key, found)
    return found
  }

  function exportNames(module: Module, stars?: Set<string>, seen = new Set<Module>()): Set<string> {
    const names = new Set(module.exports.keys())
    if (seen.has(module)) return names
    seen.add(module)
    for (const specifier of module.stars) {
      const target = resolveModule(module, specifier)
      if (typeof target === 'string') stars?.add(target)
      else for (const name of exportNames(target, stars, seen)) if (name !== 'default') names.add(name)
    }
    return names
  }

  function reach(sym: Sym): Sym {
    if (!reached.has(sym)) {
      reached.add(sym)
      queue.push(sym)
    }
    return sym
  }

  /** Records, for one piece, the names to rewrite and the tagged members, and reaches what it uses. */
  function collect(piece: Piece, merged: Set<string>) {
    const module = piece.module
    const hidden: Set<string>[] = [merged]
    const typeNames: Set<string>[] = []
    const valueNames: Set<string>[] = []
    const has = (stack: Set<string>[], name: string) => stack.some((names) => names.has(name))

    const refer = (start: number, end: number, sym: Sym) => piece.edits.push({ start, end, sym: reach(sym) })

    const visit = (node: Node, parent: Node | undefined, key: string) => {
      const type = node.type
      if (type === 'Identifier') {
        const kind = parent && referenceKind(parent, key)
        if (kind && !has(hidden, node.name) && !has(kind === 'type' ? typeNames : valueNames, node.name)) {
          const sym = lookup(module, node.name)
          if (sym) refer(node.start, node.start + node.name.length, sym)
        }
        if (node.typeAnnotation) visit(node.typeAnnotation, node, 'typeAnnotation')
        return
      }
      if (type === 'TSQualifiedName' || type === 'MemberExpression') {
        const left: Node = node.left ?? node.object
        const right: Node = node.right ?? node.property
        if (left.type === 'Identifier' && !node.computed && !has(hidden, left.name) && !has(valueNames, left.name)) {
          // A member of `import * as ns`: the declaration itself, with no namespace in between.
          const sym = lookup(module, left.name)
          const member = sym?.kind === 'namespace' ? resolveExport(sym.module!, right.name) : undefined
          if (member) return refer(node.start, node.end, member)
        }
        visit(left, node, type === 'TSQualifiedName' ? 'left' : 'object')
        if (node.computed) visit(right, node, 'property')
        return
      }
      if (type === 'TSImportType') {
        const specifier: string = node.source?.value ?? node.argument?.literal?.value
        const target = resolveModule(module, specifier)
        if (typeof target !== 'string') {
          let first: Node | undefined = node.qualifier
          while (first?.type === 'TSQualifiedName') first = first.left
          const alias = basename(target.file)
            .replace(/\.d\.ts$/, '')
            .replace(/\W/g, '_')
          const sym = first ? resolveExport(target, first.name) : namespaceOf(target, alias)
          if (!sym) throw new Error(`${module.file}: "${specifier}" does not export ${first?.name}`)
          refer(node.start, first ? first.end : node.end, sym)
        }
        if (node.typeArguments) visit(node.typeArguments, node, 'typeArguments')
        return
      }

      if (parent && MEMBER_LISTS[parent.type] === key) {
        const docs = leadingDocs(module, node.start)
        if (docs?.tag && docs.tag !== 'public') {
          let end = node.end
          while (module.text[end] === ' ') end++
          end = module.text[end] === ';' || module.text[end] === ',' ? end + 1 : node.end
          piece.edits.push({ start: docs.start, end, trim: docs.tag, member: memberName(module, node) })
        }
      }

      const types = new Set<string>()
      const values = new Set<string>()
      const scope = new Set<string>()
      for (const parameter of node.typeParameters?.params ?? [])
        if (parameter.name?.name) types.add(parameter.name.name)
      if (type === 'TSMappedType') types.add(node.key?.name ?? node.typeParameter?.name?.name)
      if (type === 'TSConditionalType') inferNames(node.extendsType, types)
      if (type === 'TSModuleDeclaration') namespaceNames(node, scope)
      if (type === 'TSEnumDeclaration') for (const member of node.body?.members ?? []) values.add(nameOf(member.id))
      if (Array.isArray(node.params)) {
        for (const parameter of node.params as Node[]) {
          const id: Node = parameter.type === 'RestElement' ? parameter.argument : parameter
          if (id.type === 'Identifier') values.add(id.name)
        }
      }
      if (types.size) typeNames.push(types)
      if (values.size) valueNames.push(values)
      if (scope.size) hidden.push(scope)

      for (const childKey in node) {
        const child = node[childKey]
        if (!child || typeof child !== 'object') continue
        if (Array.isArray(child)) {
          for (const item of child) if (item && typeof item.type === 'string') visit(item, node, childKey)
        } else if (typeof child.type === 'string') visit(child, node, childKey)
      }

      if (types.size) typeNames.pop()
      if (values.size) valueNames.pop()
      if (scope.size) hidden.pop()
    }

    visit(piece.node, undefined, '')
    piece.edits.sort((a, b) => a.start - b.start || b.end - a.end)
  }

  const entry = load(entryFile)
  const externalStars = new Set<string>()
  for (const name of exportNames(entry, externalStars)) {
    const sym = resolveExport(entry, name)
    if (sym) reach(sym).exports.push(name)
  }
  for (let index = 0; index < queue.length; index++) {
    const sym = queue[index]
    if (sym.kind === 'local') {
      const merged = new Set<string>()
      for (const piece of sym.pieces) if (piece.node.type === 'TSModuleDeclaration') namespaceNames(piece.node, merged)
      for (const piece of sym.pieces) collect(piece, merged)
    } else if (sym.kind === 'namespace') {
      sym.members = new Map()
      for (const name of exportNames(sym.module!)) {
        const member = resolveExport(sym.module!, name)
        if (member) sym.members.set(name, reach(member))
      }
    }
  }

  // Names. A declaration with one export name takes it. The others keep their own name: when that name is taken,
  // or is the export name of another declaration, the rollup would have two declarations with one name.
  const taken = new Set<string>()
  const reserved = new Set<string>()
  for (const sym of queue) {
    for (const name of sym.exports) reserved.add(name)
    if (sym.kind === 'local' && sym.exports.length === 1 && sym.exports[0] !== 'default') {
      sym.inline = true
      sym.final = sym.exports[0]
      taken.add(sym.final)
    }
  }
  for (const sym of queue) {
    if (sym.inline) continue
    if (taken.has(sym.name) || (reserved.has(sym.name) && !sym.exports.includes(sym.name))) {
      throw new Error(`Two declarations have one name: ${sym.name}`)
    }
    sym.final = sym.name
    taken.add(sym.name)
  }

  const sortKey = (sym: Sym) => sym.final.replace(/^_+/, '').toLowerCase()
  const sorted = [...queue].sort((a, b) => {
    const [keyA, keyB] = [sortKey(a), sortKey(b)]
    return keyA < keyB ? -1 : keyA > keyB ? 1 : a.final < b.final ? -1 : 1
  })

  function renderPiece(piece: Piece, kind: ReleaseTag, prefix: string): string {
    const text = piece.module.text
    let out = ''
    let at = piece.start
    for (const edit of piece.edits) {
      if (edit.start < at || (edit.trim && RANK[edit.trim] >= RANK[kind])) continue
      const replacement = edit.sym ? edit.sym.final : `/* Excluded from this release type: ${edit.member} */`
      out += text.slice(at, edit.start) + replacement
      at = edit.end
    }
    return (piece.doc && piece.doc + '\n') + prefix + piece.head + out + text.slice(at, piece.end) + piece.tail
  }

  function render(kind: ReleaseTag): string {
    const kept = (piece: Piece) => RANK[piece.tag ?? 'public'] >= RANK[kind]
    const visible = (sym: Sym) => sym.kind !== 'local' || sym.pieces.some(kept)
    const imports: string[] = []
    const blocks: string[] = []
    for (const sym of sorted) {
      if (sym.kind === 'external') {
        const clause =
          sym.imported === '*'
            ? `* as ${sym.final}`
            : sym.imported === 'default'
              ? sym.final
              : sym.imported === sym.final
                ? `{ ${sym.final} }`
                : `{ ${sym.imported} as ${sym.final} }`
        imports.push(`import ${clause} from '${sym.from}';`)
      } else if (!visible(sym)) {
        if (sym.exports.length) blocks.push(`/* Excluded from this release type: ${sym.final} */`)
        continue
      } else if (sym.kind === 'namespace') {
        const members = [...sym.members!]
          .filter(([, member]) => visible(member))
          .map(([name, member]) => `        ${member.final === name ? name : `${member.final} as ${name}`}`)
        blocks.push(`declare namespace ${sym.final} {\n    export {\n${members.join(',\n')}\n    }\n}`)
      } else {
        const prefix = sym.inline ? 'export declare ' : 'declare '
        for (const piece of sym.pieces) if (kept(piece)) blocks.push(renderPiece(piece, kind, prefix))
      }
      if (sym.inline) continue
      if (sym.exports.includes(sym.final)) blocks.push(`export { ${sym.final} }`)
      for (const name of sym.exports) if (name !== sym.final) blocks.push(`export { ${sym.final} as ${name} }`)
    }
    for (const specifier of externalStars) blocks.push(`export * from '${specifier}';`)
    blocks.push('export { }')
    return (imports.length ? imports.join('\n') + '\n\n' : '') + blocks.join('\n\n') + '\n'
  }

  const names: string[] = []
  for (const sym of queue) {
    const rank =
      sym.kind === 'local' ? Math.max(...sym.pieces.map((piece) => RANK[piece.tag ?? 'public'])) : RANK.public
    const tag = (Object.keys(RANK) as ReleaseTag[]).find((key) => RANK[key] === rank)
    for (const name of sym.exports) names.push(`${name} ${tag}\n`)
  }

  return {
    render,
    names: names.sort().join(''),
    unexported: sorted.filter((sym) => sym.kind !== 'external' && !sym.exports.length).map((sym) => sym.final),
    modules: modules.size
  }
}

function inferNames(node: Node, into: Set<string>) {
  if (node.type === 'TSInferType') into.add(node.typeParameter.name.name)
  for (const key in node) {
    const child = node[key]
    if (!child || typeof child !== 'object') continue
    if (Array.isArray(child)) {
      for (const item of child) if (item && typeof item.type === 'string') inferNames(item, into)
    } else if (typeof child.type === 'string') inferNames(child, into)
  }
}

/**
 * Compares the tracked list of exported names with the list of a bundle. The result is undefined when they are
 * equal; otherwise it is the message of the failure: the lines to add (+) and to remove (-), and how to update.
 */
export function namesDifference(tracked: string, current: string): string | undefined {
  if (tracked === current) return undefined
  const lines = (text: string) => text.split('\n').filter(Boolean)
  const [before, after] = [new Set(lines(tracked)), new Set(lines(current))]
  const changes = [
    ...lines(current)
      .filter((line) => !before.has(line))
      .map((line) => `+ ${line}`),
    ...lines(tracked)
      .filter((line) => !after.has(line))
      .map((line) => `- ${line}`)
  ]
  return [
    `The exported names are not the names of ${PLAYGROUND_NAMES}:`,
    ...(changes.length ? changes : ['(the same names in another order or with other line ends)']),
    `If the change is intended, run \`make update-snapshots\` (the build with UPDATE_SNAPSHOTS=true) and commit the file.`
  ].join('\n')
}

/** Writes the rollups of @dcl/playground-assets from its dist/index.d.ts. */
export function writePlaygroundRollups(packageFolder: string): Bundle {
  const bundle = bundleDeclarations(resolve(packageFolder, 'dist/index.d.ts'), PLAYGROUND_INLINE)
  for (const [file, kind] of Object.entries(PLAYGROUND_ROLLUPS)) {
    writeFileSync(resolve(packageFolder, file), bundle.render(kind))
  }
  return bundle
}

/**
 * Type-checks declaration files of a package with the TypeScript that this workspace pins: one run of
 * `tsc --noEmit --strict` over the files, each a module of its own, without the package's tsconfig.json, and with
 * the library a scene compiles with (`lib: ["ES2020"]`, no DOM): a name that a rollup left out is not found even
 * when the DOM has one with that name. The result is undefined when the compiler accepts them; otherwise it is the message of the failure, with the
 * compiler's lines (`dist/index.bundled.d.ts(12,9): error TS2304: Cannot find name 'Size'.`).
 */
export function typeCheckDeclarations(packageFolder: string, files: readonly string[]): string | undefined {
  const manifest = createRequire(import.meta.url).resolve('typescript/package.json')
  const { version, bin } = JSON.parse(readFileSync(manifest, 'utf8'))
  const tsc = join(dirname(manifest), bin.tsc)
  const options = ['--noEmit', '--strict', '--ignoreConfig', '--lib', 'es2020', '--pretty', 'false']
  const result = spawnSync(process.execPath, [tsc, ...options, ...files], { cwd: packageFolder, encoding: 'utf8' })
  if (result.status === 0) return undefined
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || String(result.error ?? result.signal)
  return `tsc ${version} --noEmit --strict rejects a declaration rollup:\n${output}`
}

if (process.argv[1]?.endsWith('bundle-declarations.mts')) {
  const folder = process.argv[2] ?? process.cwd()
  const bundle = writePlaygroundRollups(folder)
  const failures: string[] = []
  const rejected = typeCheckDeclarations(folder, Object.keys(PLAYGROUND_ROLLUPS))
  if (rejected) failures.push(rejected)
  if (bundle.unexported.length) failures.push(`The entry does not export: ${bundle.unexported.join(', ')}`)
  const names = resolve(folder, PLAYGROUND_NAMES)
  if (process.env.UPDATE_SNAPSHOTS) {
    mkdirSync(dirname(names), { recursive: true })
    writeFileSync(names, bundle.names)
  }
  const difference = namesDifference(existsSync(names) ? readFileSync(names, 'utf8') : '', bundle.names)
  if (difference) failures.push(difference)
  if (failures.length) {
    process.stderr.write(failures.join('\n') + '\n')
    process.exit(1)
  }
  process.stdout.write(`${Object.keys(PLAYGROUND_ROLLUPS).join(', ')}: ${bundle.modules} modules\n`)
}
