import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { promisify } from 'node:util'
import { createApp } from '../app-context.js'
import { generateAll } from '../generators/index.js'
import { createReviewManifest } from '../review-manifest.js'
import { diffFiles, ownedFiles } from '../sync.js'
import { parseAggregate } from './aggregates.js'
import { readTree, findConsumers, type Tree } from './consumers.js'
import { listFiles, readBytesIfExists, resolveContained, toPosix } from './fs-safe.js'
import { parseSource, stringValue, type SyntaxNode } from '../syntax.js'
import { importSpecifiers } from './import-specifiers.js'
import { buildOwnership, GENERATED, SNAPSHOT } from './ownership.js'
// The module resolver. `rolldown/experimental` may change in any release, which is why the tooling builds on no
// other unstable API (`../syntax.ts`). The resolver has no stable entry point, so it is the one exception:
// package.json pins rolldown to an exact version, and preview-cleanup.test.ts asserts that this version alone is
// installed and produces every answer of the resolver that this file tells apart.
import { ResolverFactory } from 'rolldown/experimental'

const execute = promisify(execFile)
const CONFIG = 'figma/figma.config.json'
const CATALOG = 'figma/review/src/review/catalog.json'
const AGGREGATES = [
  [`${GENERATED}/components/index.ts`, 'components-index'],
  [`${GENERATED}/components/manifest.ts`, 'components-manifest'],
  [CATALOG, 'catalog']
] as const
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const removablePath = (file: string) =>
  /^components\/(?:assets\/[a-f0-9]+\.svg|[A-Za-z0-9_-]+\/[A-Za-z][A-Za-z0-9]*\.(?:tsx|module\.css))$/.test(
    file
  )

async function bytes(root: string, file: string) {
  return readBytesIfExists(await resolveContained(root, file))
}

async function unchangedDirectory(base: string, staged: string, directory: string) {
  const files = new Set<string>()
  for (const root of [base, staged])
    for (const file of await listFiles(await resolveContained(root, directory)))
      files.add(toPosix(path.relative(root, file)))
  for (const file of files) {
    const before = await bytes(base, file)
    const after = await bytes(staged, file)
    if (!before || !after || !before.equals(after))
      throw new Error(`Preview cleanup cannot change protected input: ${file}`)
  }
}

async function gitContext(root: string) {
  const repository = (
    await execute('git', ['-C', root, 'rev-parse', '--show-toplevel'])
  ).stdout.trim()
  const head = (await execute('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim()
  const skipped = (await execute('git', ['-C', repository, 'ls-files', '-t', '-z'])).stdout
    .split('\0')
    .find((entry) => entry.startsWith('S '))
  if (skipped)
    throw new Error('Preview cleanup requires a full checkout to audit every tracked consumer')
  const prefix = toPosix(path.relative(await realpath(repository), await realpath(root)))
  if (prefix.startsWith('..'))
    throw new Error('Preview cleanup needs a repository-contained library')
  const committed = async (relative: string) => {
    const file = prefix ? `${prefix}/${relative}` : relative
    try {
      return (
        await execute('git', ['-C', repository, 'show', `${head}:${file}`], {
          encoding: 'buffer',
          maxBuffer: 64 * 1024 * 1024
        })
      ).stdout
    } catch {
      throw new Error(`Preview output has no committed provenance: ${relative}`)
    }
  }
  return { repository, head, prefix, committed }
}

/** The value of a JSON file that may hold comments and trailing commas, as a tsconfig.json may. */
function looseJson(file: string): unknown {
  const { program, errors } = parseSource('value.ts', `(${readFileSync(file, 'utf8')})`)
  if (errors.length) throw new Error(`Cannot read ${file}: ${errors[0]}`)
  const value = (node: SyntaxNode | null): unknown => {
    if (node?.type === 'ObjectExpression')
      return Object.fromEntries(
        node.properties.flatMap((entry) =>
          entry.type === 'Property' ? [[stringValue(entry.key), value(entry.value)]] : []
        )
      )
    if (node?.type === 'ArrayExpression') return node.elements.map(value)
    return node?.type === 'Literal' ? node.value : undefined
  }
  const [statement] = program.body
  let root: SyntaxNode | null =
    statement?.type === 'ExpressionStatement' ? statement.expression : null
  while (root?.type === 'ParenthesizedExpression') root = root.expression
  return value(root)
}

/** What a specifier is without the `?query` and the `#fragment` a bundler lets it carry; a leading `#` is a name. */
const withoutSuffix = (specifier: string) => specifier.replace(/(?<=.)[?#].*$/s, '')

type Aliases = {
  /** Absolute. */
  baseUrl?: string
  /** The `paths` of the nearest file that states them, with the folder of that file. */
  paths?: { directory: string; entries: [key: string, targets: string[]][] }
}

/**
 * The baseUrl and the paths of a tsconfig.json as the compiler inherits them: those of each file it extends, in the
 * order written, then its own; the nearest `paths` replaces the others whole. `extended` gives the file an `extends`
 * entry names, or undefined when it does not exist; such an entry, and one already in the chain, adds nothing.
 */
function inheritedAliases(
  configFile: string,
  extended: (directory: string, entry: string) => string | undefined,
  root = path.dirname(configFile),
  chain: ReadonlySet<string> = new Set()
): Aliases {
  const config = (looseJson(configFile) ?? {}) as {
    extends?: unknown
    compilerOptions?: { baseUrl?: unknown; paths?: unknown }
  }
  const directory = path.dirname(configFile)
  const within = new Set([...chain, configFile])
  const aliases: Aliases = {}
  for (const entry of [config.extends].flat()) {
    const file = typeof entry === 'string' ? extended(directory, entry) : undefined
    if (file && !within.has(file))
      Object.assign(aliases, inheritedAliases(file, extended, root, within))
  }
  // `${configDir}` is the folder of the configuration that is loaded, not of the file that writes it.
  const located = (value: string) =>
    path.resolve(
      directory,
      value.replace(/^\$\{configDir\}/, () => root)
    )
  const { baseUrl, paths } = config.compilerOptions ?? {}
  if (typeof baseUrl === 'string') aliases.baseUrl = located(baseUrl)
  if (paths && typeof paths === 'object')
    aliases.paths = {
      directory,
      entries: Object.entries(paths).map(([key, targets]) => [
        key,
        (Array.isArray(targets) ? targets : [])
          .filter((target) => typeof target === 'string')
          .map((target) => target.replace(/^\$\{configDir\}/, () => root))
      ])
    }
  return aliases
}

/**
 * The paths the aliases map a specifier to, as the compiler chooses them: none for a relative specifier; the
 * targets of the key that equals it, else of the wildcard key with the longest prefix that matches it; and the
 * baseUrl only when no key matches.
 */
function aliasTargets({ baseUrl, paths }: Aliases, specifier: string): string[] {
  if (/^\.\.?(?:\/|$)/.test(specifier)) return []
  let best: { targets: string[]; matched: string; prefix: number } | undefined
  for (const [key, targets] of paths?.entries ?? []) {
    const star = key.indexOf('*')
    if (star < 0) {
      if (key !== specifier) continue
      best = { targets, matched: '', prefix: Infinity }
      break
    }
    const [prefix, suffix] = [key.slice(0, star), key.slice(star + 1)]
    if (
      !suffix.includes('*') &&
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      prefix.length > (best?.prefix ?? -1)
    )
      best = {
        targets,
        matched: specifier.slice(prefix.length, specifier.length - suffix.length),
        prefix: prefix.length
      }
  }
  if (!best) return baseUrl ? [path.resolve(baseUrl, specifier)] : []
  const { matched } = best
  return best.targets.map((target) =>
    path.resolve(
      baseUrl ?? paths!.directory,
      target.replace('*', () => matched)
    )
  )
}

// The resolver states a module it did not find in words only. Each alternative has a test that produces it, so a
// release that rewords one fails there; any other error stops the cleanup.
const NOT_FOUND =
  /^Cannot find module |^"[^"]*" is not exported under the conditions |^Package import specifier "[^"]*" is not defined /

/**
 * Resolves a specifier from a directory as a bundler does, with the TypeScript source behind an emitted JavaScript
 * extension, to the file itself: a `?query` or a `#fragment` is not part of the path it returns. The nearest
 * tsconfig.json above the directory applies to every file below it, whatever it includes: first its own baseUrl and
 * paths with what it extends, then those of the projects it references, then no configuration.
 *
 * Returns undefined for a module that is not found, for a Node builtin, and for a specifier with no path (`''`,
 * `'?raw'`). Throws on any other resolver error, and on a tsconfig.json that cannot be read. A tsconfig.json the
 * resolver cannot load, because a file it extends or a project it references is missing, does not throw: its
 * baseUrl and paths, with those of the extended files that exist, are then applied by the compiler's rules
 * (`inheritedAliases`, `aliasTargets`).
 *
 * One resolver is kept per configuration; they cache what they read, so the function is made per plan.
 */
function importResolver() {
  const options = {
    conditionNames: ['types', 'import', 'node', 'default'],
    mainFields: ['types', 'typings', 'module', 'main'],
    extensions: ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.json'],
    extensionAlias: {
      '.js': ['.ts', '.tsx', '.d.ts', '.js', '.jsx'],
      '.jsx': ['.tsx', '.d.ts', '.jsx'],
      '.mjs': ['.mts', '.d.mts', '.mjs'],
      '.cjs': ['.cts', '.d.cts', '.cjs']
    }
  }
  const configs = new Map<string, string | undefined>()
  const nearest = (directory: string): string | undefined => {
    if (configs.has(directory)) return configs.get(directory)
    const candidate = path.join(directory, 'tsconfig.json')
    const parent = path.dirname(directory)
    const found = existsSync(candidate)
      ? candidate
      : parent === directory
        ? undefined
        : nearest(parent)
    configs.set(directory, found)
    return found
  }
  const resolvers = new Map<string, { factory: ResolverFactory; loads?: boolean }>()
  const resolver = (configFile?: string, references?: 'auto') => {
    const key = `${references ?? ''}:${configFile ?? ''}`
    const made = resolvers.get(key) ?? {
      factory: new ResolverFactory({
        ...options,
        tsconfig: configFile ? { configFile, references } : undefined
      })
    }
    resolvers.set(key, made)
    // A resolver that cannot load its configuration answers every request with that failure, also the request
    // for the configuration file itself, which exists.
    if (configFile)
      made.loads ??= made.factory.sync(path.dirname(configFile), configFile).path !== undefined
    return made
  }
  const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile() ?? false
  const find = (factory: ResolverFactory, directory: string, request: string) => {
    const result = factory.sync(directory, request)
    if (result.path) {
      // The resolver keeps the query and the fragment of the request on the path.
      let file = result.path
      while (!existsSync(file)) {
        const cut = Math.max(file.lastIndexOf('?'), file.lastIndexOf('#'))
        if (cut < 0) return result.path
        file = file.slice(0, cut)
      }
      return file
    }
    if (result.builtin || NOT_FOUND.test(result.error ?? '')) return undefined
    throw new Error(`Cannot resolve ${request} from ${directory}: ${result.error}`)
  }
  const plain = resolver().factory
  const extended = (directory: string, entry: string) => {
    if (/^\.\.?\/|^\//.test(entry) || path.isAbsolute(entry)) {
      const file = path.resolve(directory, entry)
      return ['', '.json'].map((extension) => file + extension).find(isFile)
    }
    for (const request of [entry, `${entry}/tsconfig.json`]) {
      const file = find(plain, directory, request)
      if (file?.endsWith('.json')) return file
    }
    return undefined
  }
  const aliases = new Map<string, Aliases>()
  return (directory: string, specifier: string): string | undefined => {
    if (!specifier || specifier.startsWith('?')) return undefined
    const configFile = nearest(directory)
    if (configFile) {
      const own = resolver(configFile)
      if (own.loads) {
        const found = find(own.factory, directory, specifier)
        if (found) return found
      } else {
        const inherited = aliases.get(configFile) ?? inheritedAliases(configFile, extended)
        aliases.set(configFile, inherited)
        for (const target of aliasTargets(inherited, specifier)) {
          const found = find(plain, directory, target)
          if (found) return found
        }
      }
      const referenced = resolver(configFile, 'auto')
      if (referenced.loads) {
        const found = find(referenced.factory, directory, specifier)
        if (found) return found
      }
    }
    return find(plain, directory, specifier)
  }
}

/**
 * The files of the tree that the sources and the stylesheets of the tree import, each with its importers. A source
 * file names what `importSpecifiers` reads; a stylesheet (`.css`, `.scss`) names its `url()`, `@import`, `@use`,
 * `@forward` and `composes … from` targets, relative to itself. A relative specifier that names a file of the tree
 * is that file, behind any symbolic link; every other specifier of a source file goes through `importResolver`.
 *
 * Throws, which stops the cleanup, on a source file the parser refuses (`importSpecifiers`), on a resolver error
 * other than a module that is not found (`importResolver`), and on a specifier that does not resolve while its
 * last segment names an excluded module.
 */
function importedTargets(tree: Tree, repository: string, excludedNames: ReadonlySet<string>) {
  const resolvePath = importResolver()
  const resolveImport = (file: string, specifier: string) => {
    const resolved = resolvePath(path.dirname(path.join(repository, file)), specifier)
    if (resolved) return toPosix(path.relative(repository, resolved))
    const name = path.posix.basename(withoutSuffix(specifier)).replace(/\.[cm]?[jt]sx?$/, '')
    if (excludedNames.has(name))
      throw new Error(
        `Cannot prove an unresolved module is unrelated to excluded Preview output: ${file} (${specifier})`
      )
    return undefined
  }
  const references = new Map<string, Set<string>>()
  const add = (target: string, consumer: string) => {
    const previous = references.get(target) ?? new Set<string>()
    previous.add(consumer)
    references.set(target, previous)
  }
  const root = realpathSync(repository)
  const followed = new Map<string, string>()
  // A tracked symbolic link stands for the file it points to.
  const behindLinks = (file: string) => {
    let real = followed.get(file)
    if (real === undefined) {
      try {
        real = toPosix(path.relative(root, realpathSync(path.join(root, file))))
      } catch {
        real = file
      }
      if (real.startsWith('../')) real = file
      followed.set(file, real)
    }
    return real
  }
  const resolve = (file: string, specifier: string, extensions: string[]) => {
    if (!specifier.startsWith('.')) return undefined
    for (const written of new Set([specifier, withoutSuffix(specifier)])) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), written))
      const found = [target, ...extensions.map((extension) => `${target}${extension}`)].find(
        (candidate) => tree.paths.has(candidate)
      )
      if (found) return behindLinks(found)
    }
    return undefined
  }
  for (const [file, text] of tree.texts) {
    if (/\.[cm]?[jt]sx?$/.test(file)) {
      const specifiers = new Set(importSpecifiers(path.join(repository, file), text))
      for (const specifier of specifiers) {
        const target =
          resolve(file, specifier, ['.ts', '.tsx', '/index.ts']) ?? resolveImport(file, specifier)
        if (target) add(target, file)
      }
    }
    if (/\.s?css$/.test(file))
      for (const match of text.matchAll(
        /url\(\s*['"]?([^'"\s)]+)|(?:\bfrom|@import|@use|@forward)\s+['"]([^'"]+)/g
      )) {
        // A stylesheet reference is relative to the stylesheet, with or without a leading `./`.
        const written = match[1] ?? match[2]!
        const target = resolve(
          file,
          /^\.|^\/|^[a-z][a-z0-9+.-]*:/i.test(written) ? written : `./${written}`,
          ['.css']
        )
        if (target) add(target, file)
      }
  }
  return references
}

// Integrity tables describe artifact bytes. Only recognized fingerprint pairs are bookkeeping; other fields still count.
function withoutIntegrityPairs(text: string) {
  const fingerprint = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  const table = (value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).filter(
            ([, record]) =>
              !fingerprint(record) &&
              !(
                record &&
                typeof record === 'object' &&
                fingerprint((record as { sha256?: unknown }).sha256)
              )
          )
        )
      : value
  const data = JSON.parse(text)
  if (Array.isArray(data.sources))
    for (const source of data.sources) {
      source.files = table(source.files)
      if (source.snapshot) source.snapshot.digests = table(source.snapshot.digests)
    }
  for (const field of ['publicFoundations', 'publicComponents'])
    if (data[field]) data[field].files = table(data[field].files)
  return JSON.stringify(data)
}

/** Recomputes exact derivative removals; a caller supplies no paths or identity-retirement claims. */
async function previewCleanupPlan(base: string, staged: string, requirePruned = false) {
  const app = await createApp(path.join(base, 'figma'), await resolveContained(base, CONFIG))
  const source = app.createSource('snapshot')
  await source.ready?.()
  if (path.resolve(app.cwd, app.config.snapshotDir) !== path.join(base, SNAPSHOT))
    throw new Error('Preview cleanup requires the repository capture directory')
  for (const directory of [SNAPSHOT, 'figma/ledger', 'components'])
    await unchangedDirectory(base, staged, directory)
  const lock =
    app.config.snapshotLock &&
    toPosix(path.relative(base, path.resolve(app.cwd, app.config.snapshotLock)))
  if (!lock || lock.startsWith('../'))
    throw new Error('Preview cleanup needs a contained capture lock')
  for (const file of [CONFIG, lock, 'index.ts']) {
    const before = await bytes(base, file)
    const after = await bytes(staged, file)
    if (!before || !after || !before.equals(after))
      throw new Error(`Preview cleanup cannot change protected input: ${file}`)
  }
  const fresh = await generateAll(source, {}, app.config)
  if (fresh.summary.components === 0)
    throw new Error('Preview cleanup refuses an empty ready component generation')
  const expected = new Set(fresh.files.map((file) => file.path))
  if (!expected.has('components/index.ts') || !expected.has('components/manifest.ts'))
    throw new Error('Preview cleanup refuses an incomplete generation')
  const output = await resolveContained(staged, GENERATED)
  const diff = await diffFiles(output, fresh.files)
  if (diff.added.length || diff.changed.length)
    throw new Error('Preview cleanup requires complete freshly synchronized output')
  const expectedCatalog = await createReviewManifest({ ...app, resolveOutDir: () => output })
  const catalog = await bytes(staged, CATALOG)
  if (
    !catalog ||
    JSON.stringify(JSON.parse(catalog.toString('utf8'))) !== JSON.stringify(expectedCatalog)
  )
    throw new Error('Preview cleanup requires the complete freshly derived Review catalog')

  const git = await gitContext(base)
  const baselineLock = JSON.parse((await git.committed('upstream.lock.json')).toString('utf8')) as {
    sources?: { repository?: string; files?: Record<string, { sha256?: string }> }[]
  }
  const pins = baselineLock.sources?.find(
    (source) => source.repository === 'https://github.com/decentraland/figma-design-system'
  )?.files
  if (!pins || !Object.keys(pins).length)
    throw new Error('Preview cleanup needs committed output pins')
  const excluded = (await ownedFiles(path.join(base, GENERATED))).filter(
    (file) => !expected.has(file)
  )
  const removed = new Set(excluded.map((file) => `${GENERATED}/${file}`))
  for (const relative of excluded) {
    const file = `${GENERATED}/${relative}`
    if (!removablePath(relative))
      throw new Error(`Preview cleanup cannot remove an unowned path: ${relative}`)
    const current = await bytes(base, file)
    const original = await git.committed(file)
    const key = git.prefix ? `${git.prefix}/${file}` : file
    if (!current || !current.equals(original) || pins[key]?.sha256 !== sha256(original))
      throw new Error(`Preview output is edited or lacks pinned historical provenance: ${relative}`)
    if (relative.endsWith('.tsx') || relative.endsWith('.module.css')) {
      const module = relative.replace(/\.module\.css$/, '.tsx')
      const owner = await git.committed(`${GENERATED}/${module}`)
      if (!owner.toString('utf8').startsWith('// Generated by dcl-figma '))
        throw new Error(`Preview output has no generated module owner: ${relative}`)
    }
  }
  if (requirePruned && diff.removed.length)
    throw new Error('Preview cleanup left stale output in its stage')
  if (!requirePruned && diff.removed.some((file) => !removed.has(`${GENERATED}/${file}`)))
    throw new Error('Preview cleanup found an unexpected staged artifact')

  const tree = await readTree(git.repository)
  const repositoryPath = (file: string) => (git.prefix ? `${git.prefix}/${file}` : file)
  const lockPath = repositoryPath('upstream.lock.json')
  const lockText = tree.texts.get(lockPath)
  if (lockText) tree.texts.set(lockPath, withoutIntegrityPairs(lockText))
  for (const ledger of ['figma/ledger/orphaned-assets.json', 'figma/ledger/retirements.json'])
    tree.texts.delete(repositoryPath(ledger))
  const ownedPrefix = `${repositoryPath(GENERATED)}/`
  for (const file of [...tree.paths])
    if (file.startsWith(ownedPrefix)) {
      tree.paths.delete(file)
      tree.texts.delete(file)
    }
  for (const file of fresh.files) {
    const relative = repositoryPath(`${GENERATED}/${file.path}`)
    tree.paths.add(relative)
    if (/\.(?:tsx?|css|json)$/.test(file.path)) tree.texts.set(relative, file.content)
  }
  tree.texts.set(repositoryPath(CATALOG), catalog.toString('utf8'))
  // Keep excluded paths resolvable while finding references, without keeping their obsolete source as consumers.
  for (const file of removed) tree.paths.add(repositoryPath(file))
  const references = removed.size
    ? importedTargets(
        tree,
        git.repository,
        new Set(
          excluded
            .filter((file) => file.endsWith('.tsx'))
            .map((file) => path.posix.basename(file, '.tsx'))
        )
      )
    : new Map<string, Set<string>>()
  const modules = new Map(
    [...expected]
      .filter((file) => file.endsWith('.tsx'))
      .map((file) => [path.posix.basename(file, '.tsx'), file])
  )
  const excludedModules = new Map(
    excluded
      .filter((file) => file.endsWith('.tsx'))
      .map((file) => [path.posix.basename(file, '.tsx'), file])
  )
  for (const file of fresh.files.filter((file) => file.path.endsWith('.tsx')))
    for (const match of file.content.matchAll(/\bref:\s*\{\s*component:\s*['"]([^'"]+)['"]/g)) {
      const target = excludedModules.get(match[1]!)
      if (target && !modules.has(match[1]!))
        throw new Error(`Ready preview still references excluded component: ${target}`)
    }
  for (const file of removed) {
    const target = repositoryPath(file)
    const consumers = file.endsWith('.svg')
      ? findConsumers(tree, target).map((consumer) => consumer.file)
      : [...(references.get(target) ?? [])]
    if (consumers.length)
      throw new Error(`Preview output still has a surviving consumer: ${file} (${consumers[0]})`)
  }
  const artifacts = new Set(removed)
  const beforeOwnership = await buildOwnership(base)
  const afterOwnership = await buildOwnership(staged)
  for (const [file, kind] of AGGREGATES) {
    const before = await bytes(base, file)
    const after = await bytes(staged, file)
    const previous = before && parseAggregate(kind, before.toString('utf8'), beforeOwnership)
    const next = after && parseAggregate(kind, after.toString('utf8'), afterOwnership)
    if (!next) throw new Error(`Fresh preview aggregate is missing: ${file}`)
    for (const key of previous?.entries.keys() ?? [])
      if (!next.entries.has(key)) artifacts.add(`${file}#${key}`)
  }
  return { head: git.head, removed: [...removed].sort(), artifacts }
}

export { importResolver, previewCleanupPlan }
