import { randomBytes } from 'crypto'
import { constants } from 'fs'
import path from 'path'
import i18next from 'i18next'

import type { CliComponents } from '../components'

type Fs = CliComponents['fs']
type Components = Pick<CliComponents, 'fs' | 'logger'>
type Setting = { file: string; value: unknown }
// a JSON object, and the document of a tsconfig file
type Dictionary = Record<string, unknown>
type Config = Dictionary

const isDictionary = (value: unknown): value is Dictionary =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Why a tool leaves a tsconfig file, or a correction, to the compiler: a case this reader expects, said under
 * DEBUG. Any other error is a fault of this code and is not caught.
 */
class Unread extends Error {}

// TypeScript 7 removed these
const REMOVED_OPTIONS = ['baseUrl', 'downlevelIteration']
// TypeScript 7 does not know these: it rejects each file that gives one a value, whatever the files that extend it say
const UNKNOWN_OPTIONS = ['suppressExcessPropertyErrors']
// a setting when it is a string: a value of another type matches no name
const word = (value: unknown) => (typeof value === 'string' ? value : '')
// the "moduleResolution" values that TypeScript 7 removed
const NODE_RESOLUTION = /^(node|node10|classic)$/i
// with these, "bundler" finds a file of a package by its path, as "node" did, whatever the package's "exports" say
const AS_NODE = ['resolvePackageJsonExports', 'resolvePackageJsonImports']
// the "module" values that every compiler that has "bundler" accepts with it
const ES_MODULE = /^(es6|es2015|es2020|es2022|esnext|preserve)$/i
// the compiler options that name a file or a folder, from the folder of the file that sets them
const PATH_OPTIONS = ['rootDir', 'outDir', 'declarationDir', 'tsBuildInfoFile', 'outFile', 'rootDirs', 'typeRoots']
// the folders that have the output of the compiler: without "rootDir", their layout starts at the folder of the tsconfig
const OUTPUT_OPTIONS = ['outDir', 'declarationDir', 'composite']

// at the start of a path of any file of the chain, it stands for the folder of the scene's tsconfig.json
const CONFIG_DIR = '${configDir}'

/**
 * Where a path of a tsconfig file points, as the compiler reads it: from the folder of the file that has it,
 * or from the folder of the scene's tsconfig.json (`root`) when it starts with `${configDir}`. A path that starts
 * at a root (see rooted) is not below that folder, with either slash: the compiler reads `\` as `/`.
 */
const located = (root: string, file: string, value: string) =>
  value.startsWith(CONFIG_DIR)
    ? path.join(root, value.slice(CONFIG_DIR.length))
    : path.resolve(path.dirname(file), rooted(value) ? value.replace(/\\/g, '/') : value)

const RELATIVE = /^\.\.?([\\/]|$)/

// the most bytes of a file this reader takes whole: a larger one is not read
export const FILE_BYTES = 1 << 20

// the most objects and lists, one inside the other, that a tsconfig file is read with
export const NESTED = 64

type Token = { text: string; index: number; comment?: true }

const SPACE = /\s/
const LINE_END = /[\n\r\u2028\u2029]/
const MARKS = '{}[]:,'

/**
 * The strings, comments, punctuation marks and bare words of a tsconfig file, each with its offset, in one pass
 * over the text: every character is read once, so a file costs its length whatever it holds. A string or a block
 * comment that does not end, and a `/` that starts no comment, are not JSON with comments. A file nested deeper
 * than NESTED is not read either: no reader of the tokens goes deeper.
 */
function tokens(text: string): Token[] {
  const found: Token[] = []
  const fail = (): never => {
    throw new Unread('not JSON with comments')
  }
  let depth = 0
  for (let at = 0; at < text.length;) {
    const start = at
    const char = text[at]
    if (SPACE.test(char)) {
      at++
      continue
    }
    if (char === '"') {
      for (at++; text[at] !== '"'; at++) {
        if (at >= text.length) fail()
        // an escape takes the next character, which is not the end of a line
        if (text[at] === '\\' && (++at >= text.length || LINE_END.test(text[at]))) fail()
      }
      at++
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && !LINE_END.test(text[at])) at++
    } else if (char === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2)
      if (end === -1) fail()
      at = end + 2
    } else if (char === '/') {
      fail()
    } else if (MARKS.includes(char)) {
      at++
      if (char === '{' || char === '[') depth++
      else if ((char === '}' || char === ']') && depth > 0) depth--
      if (depth > NESTED) throw new Unread(`nested deeper than ${NESTED} objects and lists`)
    } else {
      while (at < text.length && !SPACE.test(text[at]) && !MARKS.includes(text[at]) && !'"/'.includes(text[at])) at++
    }
    found.push(
      char === '/'
        ? { text: text.slice(start, at), index: start, comment: true }
        : { text: text.slice(start, at), index: start }
    )
  }
  return found
}

// a control character that is not a line end, alone or after a backslash
const CONTROL = /\\[^]|[\u0000-\u0009\u000b\u000c\u000e-\u001f]/g

// a token as strict JSON has it: the compiler takes a control character inside a string, such as a tab, and
// JSON.parse does not, so it is written as its escape. A line end is not one: no reader takes a string with it
const strictToken = (token: string) =>
  token.replace(CONTROL, (found) =>
    found.length > 1 ? found : `\\u${found.charCodeAt(0).toString(16).padStart(4, '0')}`
  )

// whether `names`, the names of an object so far, already has the one `token` is; the name is added to them
function repeated(names: Set<string> | undefined, token: string) {
  let name: unknown
  try {
    name = JSON.parse(token)
  } catch {
    return false
  }
  if (typeof name !== 'string' || !names) return false
  return names.size === names.add(name).size
}

// a tsconfig file may have comments, trailing commas and a byte order mark
const parse = (text: string) => documentOf(text).document

/**
 * The document of a tsconfig file, and whether its text is plain: one that a strict reader of JSON with comments
 * takes too, with no other white space between its tokens than JSON has, no control character inside a string, no
 * name given twice in one object (such a reader refuses a second member of a name it knows) and no `//` comment
 * that a carriage return ends without a line feed (it reads on to the next line feed).
 */
function documentOf(text: string): { document: unknown; plain: boolean } {
  const body = text.replace(/^\uFEFF/, '')
  const all = tokens(body)
  // for each token, the next one that is not a comment
  const following: (Token | undefined)[] = []
  let after: Token | undefined
  for (let index = all.length - 1; index >= 0; index--) {
    following[index] = after
    if (!all[index].comment) after = all[index]
  }
  // each white space character between two tokens is a plain space: the compiler takes more of them than
  // JSON.parse does; a comment is white space, as the compiler reads it, so the words on its two sides stay two
  // words; a comma before a closing brace or bracket is left out
  const json: string[] = []
  const jsonSpace = (from: number, to?: number) => /^[ \t\n\r]*$/.test(body.slice(from, to))
  let plain = true
  let end = 0
  // the names of each object that is open, and none for a list
  const names: (Set<string> | undefined)[] = []
  all.forEach((token, index) => {
    plain &&= jsonSpace(end, token.index)
    json.push(' '.repeat(token.index - end))
    end = token.index + token.text.length
    const trailing = token.text === ',' && ['}', ']'].includes(following[index]?.text ?? '')
    if (token.comment) {
      json.push(' ')
      plain &&= !(token.text.startsWith('//') && body[end] === '\r' && body[end + 1] !== '\n')
    } else if (!trailing) {
      json.push(strictToken(token.text))
      plain &&= json[json.length - 1] === token.text
      if (token.text === '{' || token.text === '[') names.push(token.text === '{' ? new Set() : undefined)
      else if (token.text === '}' || token.text === ']') names.pop()
      else if (following[index]?.text === ':') plain &&= !repeated(names[names.length - 1], json[json.length - 1])
    }
  })
  try {
    return { document: JSON.parse(json.join('')), plain: plain && jsonSpace(end) }
  } catch (error) {
    throw new Unread(`not JSON with comments (${(error as Error).message})`)
  }
}

const isFile = (fs: Fs, file: string) =>
  fs.stat(file).then(
    (stat) => stat.isFile(),
    () => false
  )

// the text of a file that a tool reads whole: not one over FILE_BYTES, and nothing that is not a file, such as a
// device that never ends
async function readText(fs: Fs, file: string): Promise<string> {
  const stat = await fs.stat(file)
  if (!stat.isFile()) throw new Unread(`${file} is not a file`)
  if (stat.size > FILE_BYTES) throw new Unread(`${file} is larger than ${FILE_BYTES} bytes`)
  return fs.readFile(file, 'utf-8')
}

/**
 * What the package.json of a folder says to this reader: nothing when the folder has none, and otherwise whether it
 * has "exports", its "name" and the file its "tsconfig" names. A package.json that is not read (not a file, over
 * FILE_BYTES, nested deeper than NESTED, not JSON, not an object) has no member.
 */
type Manifest = { exports: boolean; name?: string; tsconfig?: string }

async function manifest(fs: Fs, folder: string): Promise<Manifest | undefined> {
  const file = path.join(folder, 'package.json')
  if (!(await fs.lstat(file).catch(() => undefined))) return
  try {
    const content = await readText(fs, file)
    tokens(content)
    const parsed: unknown = JSON.parse(content)
    if (!isDictionary(parsed)) return { exports: false }
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
    const exports = Object.prototype.hasOwnProperty.call(parsed, 'exports')
    return { exports, name: text(parsed.name), tsconfig: text(parsed.tsconfig) }
  } catch (error) {
    if (!(error instanceof Unread) && !(error instanceof SyntaxError) && !isSystemError(error)) throw error
    return { exports: false }
  }
}

// a package whose "exports" may hide the file: only the compiler says which file the value names
const HIDDEN = Symbol('a file only the compiler can name')

/**
 * The file an "extends" value names, as TypeScript 7.0.2 finds it (each rule is one `tsc --showConfig` shows):
 * - a value that starts with `./` or `../`, or an absolute one, is a path from the folder of the file that has it:
 *   that file, or the path with `.json` when there is no such file and the path does not end with `.json`;
 * - any other value is looked up as a package in the `node_modules` of the folder and of each folder above it: a
 *   file (`.json` in the place of `.ts`, `.js` or `.json`, or added) or a folder: the "tsconfig" of its
 *   package.json, then its `tsconfig.json`;
 * - a file found as a package is the file its links lead to: its own paths are from where it really is.
 * A `#` name, a package whose package.json has "exports", and the name of the package the file is in when its
 * package.json has "exports", are the compiler's to read: this reader names no file for them, and the chain is not
 * read to its end.
 *
 * One resolver reads the values of one chain: it reads the package.json of a folder once, whatever the number of
 * values that are looked up from that folder.
 */
export class ExtendsResolver {
  private manifests = new Map<string, Promise<Manifest | undefined>>()

  constructor(private fs: Fs) {}

  private manifest(folder: string) {
    let read = this.manifests.get(folder)
    if (!read) this.manifests.set(folder, (read = manifest(this.fs, folder)))
    return read
  }

  async resolve(from: string, specifier: string): Promise<string | undefined> {
    const directory = path.dirname(from)
    const name = specifier.replace(/\\/g, '/')
    if (!name) return
    if (path.isAbsolute(name) || name.startsWith('./') || name.startsWith('../')) {
      const file = path.resolve(directory, name)
      if (await isFile(this.fs, file)) return file
      return !file.endsWith('.json') && (await isFile(this.fs, `${file}.json`)) ? `${file}.json` : undefined
    }
    if (name.startsWith('#') || name.includes(':') || (await this.ownName(directory, name))) return
    for (let folder = directory; ; folder = path.dirname(folder)) {
      if (path.basename(folder) !== 'node_modules') {
        const found = await this.installed(path.join(folder, 'node_modules'), name)
        if (found === HIDDEN) return
        if (found) return this.fs.realpath(found)
      }
      if (path.dirname(folder) === folder) return
    }
  }

  // whether the value names the package the file is in (the nearest package.json at or above its folder), which
  // the compiler reads through the "exports" of that package.json
  private async ownName(directory: string, name: string) {
    for (let folder = directory; ; folder = path.dirname(folder)) {
      const own = await this.manifest(folder)
      if (own) return own.exports && !!own.name && (name === own.name || name.startsWith(`${own.name}/`))
      if (path.dirname(folder) === folder) return false
    }
  }

  private async installed(nodeModules: string, name: string) {
    let slash = name.indexOf('/')
    if (name.startsWith('@')) slash = name.indexOf('/', slash + 1)
    const [packageName, rest] = slash === -1 ? [name, ''] : [name.slice(0, slash), name.slice(slash + 1)]
    const candidate = path.join(nodeModules, name)
    const root = await this.manifest(path.join(nodeModules, packageName))
    if (root?.exports) return HIDDEN
    const own = rest ? await this.manifest(candidate) : root
    return (await this.file(candidate)) ?? (await this.folder(candidate, own?.tsconfig))
  }

  // a file by its name: `.json` in the place of an extension the compiler knows, or added
  private async file(candidate: string) {
    const known = /\.(?:d\.ts|ts|js|json)$/.exec(path.basename(candidate))
    for (const each of [known && `${candidate.slice(0, -known[0].length)}.json`, `${candidate}.json`]) {
      if (each && (await isFile(this.fs, each))) return each
    }
  }

  // a folder: the "tsconfig" of its package.json, a file or a folder, then its tsconfig.json
  private async folder(candidate: string, tsconfig: string | undefined) {
    if (tsconfig) {
      const named = path.resolve(candidate, tsconfig)
      const found = (await this.file(named)) ?? (await this.file(path.join(named, 'tsconfig')))
      if (found) return found
    }
    return this.file(path.join(candidate, 'tsconfig'))
  }
}

// a "paths" target for a file, written from the folder of the tsconfig file that has it
function relativeTarget(folder: string, file: string) {
  const relative = path.relative(folder, file).split(path.sep).join('/')
  return relative === '..' || relative.startsWith('../') ? relative : `./${relative}`
}

// a path that starts at a root: `/`, `\\` or a drive
const rooted = (value: string) => /^[\\/]/.test(value) || path.isAbsolute(value)

/**
 * A "paths" target for `target` below `base`, a "baseUrl" that starts at a root: written from that root, as the
 * file has it, with `/`. A climb from the folder of the file to it would name another place in another folder,
 * and none from another drive.
 */
function rootedTarget(base: string, target: string) {
  const whole = `${base}/${target}`.replace(/\\/g, '/')
  const root = /^[^/]*\/+/.exec(whole)![0]
  const parts: string[] = []
  for (const part of whole.slice(root.length).split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return root + parts.join('/')
}

// a "paths" entry, and a "paths" value, as JSON on one line
const pathsEntry = ([key, targets]: [string, string[]]) =>
  `${JSON.stringify(key)}: [${targets.map((target) => JSON.stringify(target)).join(', ')}]`
const pathsObject = (paths: [string, string[]][]) => `{ ${paths.map(pathsEntry).join(', ')} }`

// the most files a chain is read to, and the most "extends" values that are looked up for it: the compiler has no
// limit, and a chain past this one is left to it
export const CHAIN_FILES = 128

// an error of the file system, such as a file that is not there or that this user may not read
const isSystemError = (error: unknown): error is NodeJS.ErrnoException =>
  typeof error === 'object' && error !== null && typeof (error as NodeJS.ErrnoException).code === 'string'

/**
 * What a tsconfig file says, when its values have the shapes the compiler takes: the root is an object,
 * and "compilerOptions" and its "paths" are objects when the file has them (null stands for none). The compiler
 * rejects a file with any other shape, and this reader does not read it. `bases` is what "extends" lists: each
 * one is to be a string.
 */
function shape(document: unknown): { config: Config; options: Dictionary; bases: unknown[] } {
  if (!isDictionary(document)) throw new Unread('the root is not an object')
  const options = document.compilerOptions ?? {}
  if (!isDictionary(options)) throw new Unread('"compilerOptions" is not an object')
  if ((options.paths ?? null) !== null && !isDictionary(options.paths)) throw new Unread('"paths" is not an object')
  return { config: document, options, bases: document.extends === undefined ? [] : [document.extends].flat() }
}

/**
 * The files of a tsconfig chain, each file after the files it extends, and the compiler options that apply,
 * each with the file that sets it: a file overrides the files it extends, and null clears a setting.
 * `text` stands for the content of the scene's tsconfig.json when it is not the one on disk. `complete` is
 * false when a file of the chain cannot be read or found, is over FILE_BYTES or has a value of another shape than
 * the compiler takes, when a file extends itself through others, or when the chain has more than CHAIN_FILES
 * files or "extends" values: the type checker is the one that reports it, and `reason` says the first of them.
 * `plain` says that every file is one that a strict reader of JSON with comments takes (see documentOf): a
 * bundler may be such a reader.
 *
 * The compiler gives each file the settings of the files it extends, a later one of a list over an earlier one,
 * then its own. So a file that two files extend counts where it is met last, and it is read once: the files are
 * walked from the nearest, the later of a list first, and a file met again adds nothing after its first place.
 */
async function readConfig(fs: Fs, tsconfig: string, text?: string) {
  // the nearest file first
  const nearest: { file: string; config: Config; options: Dictionary }[] = []
  // each file met, and whether the files it extends are still read
  const open = new Map<string, boolean>()
  let plain = true
  let reason: string | undefined
  const incomplete = (why: string) => void (reason ??= why)
  const resolver = new ExtendsResolver(fs)
  // each value that is looked up, whether it names a file or not, and a file that was read before or not
  let values = 0
  const read = async (file: string) => {
    if (open.size === CHAIN_FILES) return incomplete(`the chain has more than ${CHAIN_FILES} files`)
    let shaped: ReturnType<typeof shape>
    try {
      const given = file === tsconfig && text !== undefined
      if (given && Buffer.byteLength(text) > FILE_BYTES) throw new Unread(`larger than ${FILE_BYTES} bytes`)
      const content = documentOf(given ? text : await readText(fs, file))
      shaped = shape(content.document)
      plain &&= content.plain
    } catch (error) {
      // a file that is not there, that is not read, or that is not a tsconfig file
      if (!(error instanceof Unread) && !isSystemError(error)) throw error
      return incomplete(`${file}: ${error.message}`)
    }
    const { config, options, bases } = shaped
    open.set(file, true)
    nearest.push({ file, config, options })
    for (const specifier of [...bases].reverse()) {
      if (values === CHAIN_FILES) {
        incomplete(`the chain has more than ${CHAIN_FILES} "extends" values`)
        break
      }
      values++
      let base: string | undefined
      if (typeof specifier === 'string') {
        try {
          base = await resolver.resolve(file, specifier)
        } catch (error) {
          if (!isSystemError(error)) throw error
          incomplete(`${file}: ${error.message}`)
          continue
        }
      }
      if (typeof specifier !== 'string') incomplete(`${file}: "extends" is not a string or a list of strings`)
      else if (!base) incomplete(`${file}: the file that "extends" names is not found (${specifier})`)
      else if (open.get(base)) incomplete(`${file}: it extends itself through ${base}`)
      else if (!open.has(base)) await read(base)
    }
    open.set(file, false)
  }
  await read(tsconfig)
  const files = nearest.reverse()
  const settings = new Map<string, Setting>()
  for (const { file, options } of files) {
    for (const [name, value] of Object.entries(options)) settings.set(name, { file, value })
  }
  return { files, settings, complete: reason === undefined, reason, plain }
}

/**
 * Where a "paths" target points: a target was relative to baseUrl; without it, to the folder of the
 * file that has "paths".
 */
function pathsBase(root: string, settings: Map<string, Setting>) {
  const paths = settings.get('paths')!
  return baseUrlFolder(root, settings) ?? path.dirname(paths.file)
}

// "baseUrl" as its file has it, when it starts at a root (see rootedTarget)
function rootedBaseUrl(settings: Map<string, Setting>) {
  const baseUrl = settings.get('baseUrl')?.value
  return typeof baseUrl === 'string' && rooted(baseUrl) ? baseUrl : undefined
}

// the folder "baseUrl" names, when a file of the chain sets it
function baseUrlFolder(root: string, settings: Map<string, Setting>) {
  const baseUrl = settings.get('baseUrl')
  return typeof baseUrl?.value === 'string' ? located(root, baseUrl.file, baseUrl.value) : undefined
}

/**
 * Each "paths" target that TypeScript 7 does not accept, with the target to write in its place, in the
 * file that has "paths". A target that starts with `${configDir}` names its folder by itself, as one that starts
 * at a root does (see rooted). A target is written from the folder of that file, and from the root when "baseUrl"
 * starts at one.
 */
function pathsReplacements(root: string, settings: Map<string, Setting>) {
  const paths = settings.get('paths')
  const replacements: { target: string; replacement: string }[] = []
  if (!paths?.value) return replacements
  const directory = path.dirname(paths.file)
  const base = pathsBase(root, settings)
  const far = rootedBaseUrl(settings)
  for (const target of Object.values(paths.value).flat()) {
    if (typeof target !== 'string' || rooted(target) || target.startsWith(CONFIG_DIR)) continue
    if (base === directory && RELATIVE.test(target)) continue
    const replacement =
      far === undefined ? relativeTarget(directory, path.resolve(base, target)) : rootedTarget(far, target)
    replacements.push({ target, replacement })
  }
  return replacements
}

type Node = { start: number; end: number; value?: unknown; members?: Member[]; items?: Node[]; comma?: number }
type Member = { key: string; start: number; value: Node; comma?: number }

// a string, a number, true, false or null, as the file has it: any other word is not a tsconfig file
function literal(word: string): unknown {
  try {
    return JSON.parse(strictToken(word))
  } catch {
    throw new Unread('not a tsconfig file')
  }
}

// where each value of a tsconfig file starts and ends, so that an edit keeps the rest of the text
function syntaxTree(text: string): Node {
  const all = tokens(text).filter((token) => !token.comment)
  let next = 0
  const take = (expected?: string) => {
    const token = all[next++]
    if (!token || (expected && token.text !== expected)) throw new Unread('not a tsconfig file')
    return { text: token.text, start: token.index }
  }
  const value = (): Node => {
    const { text: open, start } = take()
    if (open !== '{' && open !== '[') return { start, end: start + open.length, value: literal(open) }
    const close = open === '{' ? '}' : ']'
    const node: Node = open === '{' ? { start, end: 0, members: [] } : { start, end: 0, items: [] }
    while (all[next]?.text !== close) {
      let entry: Member | Node
      if (node.members) {
        const key = take()
        take(':')
        const name = literal(key.text)
        if (typeof name !== 'string') throw new Unread('not a tsconfig file')
        entry = { key: name, start: key.start, value: value() }
        node.members.push(entry)
      } else node.items!.push((entry = value()))
      if (all[next]?.text === ',') entry.comma = take().start
      else if (all[next]?.text !== close) throw new Unread('not a tsconfig file')
    }
    node.end = take().start + 1
    return node
  }
  return value()
}

// as in JSON.parse, the last of two settings with the same name applies
const member = (node: Node | undefined, key: string) => node?.members?.filter((each) => each.key === key).pop()
// how many members of an object have that name
const count = (node: Node | undefined, key: string) => node?.members?.filter((each) => each.key === key).length ?? 0

const splice = (text: string, start: number, end: number, by: string) => text.slice(0, start) + by + text.slice(end)

// a member as the file has it, from its name to the end of its value
const memberText = (text: string, each: Member) => text.slice(each.start, each.value.end)

// whether the rest of a line is white space, with at most one `//` comment: read once, whatever its length
function blankOrLineComment(rest: string) {
  const from = rest.trimStart()
  if (!from.startsWith('//')) return from === ''
  const end = from.search(/[\n\r\u2028\u2029]/)
  return end === -1 || from.slice(end).trim() === ''
}

/**
 * What goes from `text` with the members of an object at the indexes `named`, as ranges in the order of the file:
 * each member with its comma, and its line, with the comment at its end, when nothing else is on it; the comma
 * before a member that was the last one goes too. The members are taken the last one first, and each range is
 * found in the text that the ranges after it leave, so no text is written for a member: a file costs its length
 * whatever the number of members.
 */
function deletedRanges(text: string, all: Member[], named: number[]): [from: number, to: number][] {
  const commas = all.map((each) => each.comma)
  // the ranges, the last one of the file first: no two of them meet
  const gone: [number, number][] = []
  // where the text goes on from `at`, and how many of the ranges are after that place, of the `left` nearest
  const kept = (at: number, left: number): [number, number] => {
    while (left > 0 && gone[left - 1][0] === at) at = gone[--left][1]
    return [at, left]
  }
  for (const index of [...named].reverse()) {
    const { start, value } = all[index]
    const comma = commas[index]
    const after = kept(comma === undefined ? value.end : comma + 1, gone.length)
    let [to, left] = after
    // the member starts its line, and the rest of the line, as it is left, is white space or a `//` comment
    let from = start
    while (from > 0 && text[from - 1] !== '\n' && SPACE.test(text[from - 1])) from--
    let alone = from === 0 || text[from - 1] === '\n'
    if (alone) {
      const rest: string[] = []
      while (to < text.length && rest[rest.length - 1] !== '\n') {
        rest.push(text[to])
        ;[to, left] = kept(to + 1, left)
      }
      alone = blankOrLineComment(rest.join(''))
    }
    if (!alone) {
      ;[from, [to, left]] = [start, after]
      while (text[to] === ' ' || text[to] === '\t') [to, left] = kept(to + 1, left)
    }
    // the ranges it reached are a part of it
    gone.length = left
    gone.push([from, to])
    // the comma after it goes with it; when it is the last member, the comma before it
    const previous = index > 0 ? commas[index - 1] : undefined
    if (comma === undefined && previous !== undefined) {
      gone.push([previous, previous + 1])
      commas[index - 1] = undefined
    }
  }
  return gone.reverse()
}

/**
 * The length of the rest of the line of `at`, when it is comments and nothing else: block comments that end on
 * the line, then at most one `//` comment. Zero for any other line. Each block comment is read to its own end,
 * and what follows it is read as the line was: a brace after a comment is not a part of one.
 */
function commentsToLineEnd(text: string, at: number): number {
  const rest = text.slice(at)
  const stop = rest.search(/[\r\n]/)
  const line = stop === -1 ? rest : rest.slice(0, stop)
  if (stop !== -1 && !/^\r?\n/.test(rest.slice(stop, stop + 2))) return 0
  for (let from = 0; ;) {
    let next = from
    while (line[next] === ' ' || line[next] === '\t') next++
    // the line ends here, or a `//` comment starts after white space
    if (from === line.length || line.startsWith('//', next)) return line.length
    const close = line.startsWith('/*', next) ? line.indexOf('*/', next + 2) : -1
    if (close === -1) return 0
    from = close + 2
  }
}

/**
 * Adds a member after the last one of an object: on a line of its own, with the same indentation, when the
 * last one starts a line, and after a space when it does not. A comment at the end of the last member's line
 * stays with that member.
 */
function addMember(text: string, object: Node, added: string): string {
  const members = object.members!
  const last = members[members.length - 1]
  if (!last) {
    const inside = text.slice(object.start + 1, object.end - 1)
    return inside.trim()
      ? splice(text, object.start + 1, object.start + 1, ` ${added}`)
      : splice(text, object.start + 1, object.end - 1, ` ${added} `)
  }
  const before =
    members.length > 1
      ? text.slice(members[members.length - 2].comma! + 1, last.start)
      : text.slice(object.start + 1, last.start)
  const separator = /\r?\n[ \t]*$/.exec(before)?.[0] ?? ' '
  let at = last.comma === undefined ? last.value.end : last.comma + 1
  if (separator !== ' ') at += commentsToLineEnd(text, at)
  return last.comma === undefined
    ? splice(splice(text, at, at, `${separator}${added}`), last.value.end, last.value.end, ',')
    : splice(text, at, at, `${separator}${added},`)
}

/** One edit that a tool made to a tsconfig file: the text it replaced and the text it wrote, either may be empty. */
export type TsconfigEdit = { file: string; from: string; to: string }

// one step of the correction; a member is a member of "compilerOptions"
type Step =
  | { remove: string } // deletes every member of that name, the last one first
  | { replace: string; by: string } // writes another member in the place of the last one, and deletes the others
  | { set: string; value: string } // writes the value of a member, and the member when the file does not have it
  | { target: [entry: number, item: number]; value: string } // writes a target of "paths"
  | { path: string } // adds an entry to "paths"
type TargetStep = Extract<Step, { target: unknown }>

// an edit, with the name of the setting it removed or gave a value, and the object it added a member to
type Change = { from: string; to: string; name?: string; into?: string }

/**
 * Deletes every member of "compilerOptions" named `name`, the last one first, with one change for each; with
 * `by`, that text is written in the place of the last one. The file is read once and its text written once,
 * whatever the number of members (see deletedRanges).
 */
function applyToEach(text: string, options: Node, name: string, by?: string): { text: string; changes: Change[] } {
  const all = options.members!
  const named = all.flatMap((each, index) => (each.key === name ? [index] : []))
  if (!named.length) throw new Unread(`"compilerOptions" has no ${name}`)
  const last = by === undefined ? undefined : all[named.pop()!]
  const changes: Change[] = last ? [{ from: memberText(text, last), to: by!, name }] : []
  for (const index of [...named].reverse()) changes.push({ from: memberText(text, all[index]), to: '', name })
  const pieces: string[] = []
  let at = 0
  for (const [from, to] of deletedRanges(text, all, named)) {
    pieces.push(text.slice(at, from))
    at = to
  }
  // the member that is written in the place of the last one is after everything that goes
  if (last) {
    pieces.push(text.slice(at, last.start), by!)
    at = last.value.end
  }
  pieces.push(text.slice(at))
  return { text: pieces.join(''), changes }
}

// the text after one step that is not a "paths" target, with one change for each member it wrote or deleted
function applyStep(text: string, step: Exclude<Step, TargetStep>): { text: string; changes: Change[] } {
  const options = member(syntaxTree(text), 'compilerOptions')?.value
  if (!options?.members) throw new Unread('not a tsconfig file')
  if ('remove' in step) return applyToEach(text, options, step.remove)
  if ('replace' in step) return applyToEach(text, options, step.replace, step.by)
  if ('set' in step) {
    const found = member(options, step.set)
    if (!found) {
      const to = `${JSON.stringify(step.set)}: ${step.value}`
      return { text: addMember(text, options, to), changes: [{ from: '', to }] }
    }
    const to = text.slice(found.start, found.value.start) + step.value
    const changes = [{ from: memberText(text, found), to, name: step.set }]
    return { text: splice(text, found.value.start, found.value.end, step.value), changes }
  }
  const paths = member(options, 'paths')?.value
  if (!paths?.members) throw new Unread('"paths" is not an object a member can be added to')
  return { text: addMember(text, paths, step.path), changes: [{ from: '', to: step.path, into: 'paths' }] }
}

/**
 * Writes targets of "paths", given in the order the file has them, in one reading of the file: a file with many
 * targets costs its length once. The changes are in the order of the steps.
 */
function applyTargets(text: string, steps: TargetStep[]): { text: string; changes: Change[] } {
  const paths = member(member(syntaxTree(text), 'compilerOptions')?.value, 'paths')?.value
  if (!paths?.members) throw new Unread('not a tsconfig file')
  const pieces: string[] = []
  const changes: Change[] = []
  let at = 0
  for (const step of steps) {
    const entry = paths.members[step.target[0]].value
    const target = step.target[1] < 0 ? entry : entry.items![step.target[1]]
    changes.push({ from: text.slice(target.start, target.end), to: step.value })
    pieces.push(text.slice(at, target.start), step.value)
    at = target.end
  }
  pieces.push(text.slice(at))
  return { text: pieces.join(''), changes }
}

// whether two values of a tsconfig file say the same: the members of an object in any order
function same(one: unknown, other: unknown): boolean {
  if (Array.isArray(one) || Array.isArray(other)) {
    if (!Array.isArray(one) || !Array.isArray(other) || one.length !== other.length) return false
    return one.every((each, index) => same(each, other[index]))
  }
  if (!isDictionary(one) || !isDictionary(other)) return one === other
  const names = Object.keys(one)
  const has = (name: string) => Object.prototype.hasOwnProperty.call(other, name)
  return names.length === Object.keys(other).length && names.every((name) => has(name) && same(one[name], other[name]))
}

/**
 * Whether `corrected` says what `original` says with each step made to its "compilerOptions", and nothing else:
 * both texts are parsed, the steps are made to the document of the first, and the two documents are compared. An
 * edit of the text that puts a member in another object than the step names, or that changes another value, does
 * not hold: the file is then left as it is.
 */
export function stepsHold(original: string, corrected: string, steps: Step[]): boolean {
  let meant: unknown
  let got: unknown
  try {
    meant = parse(original)
    got = parse(corrected)
  } catch (error) {
    if (!(error instanceof Unread)) throw error
    return false
  }
  const options = isDictionary(meant) ? meant.compilerOptions : undefined
  if (!isDictionary(options)) return false
  const entries = member(member(syntaxTree(original), 'compilerOptions')?.value, 'paths')?.value.members ?? []
  // of two entries with one name the last one applies: a target of an earlier one changes no setting
  const applied = new Map(entries.map((each, index) => [each.key, index]))
  // a member a step writes, as the object `{ member }`
  const written = (text: string) => parse(`{${text}}`) as Dictionary
  for (const step of steps) {
    if ('remove' in step) delete options[step.remove]
    else if ('replace' in step) {
      delete options[step.replace]
      Object.assign(options, written(step.by))
    } else if ('set' in step) options[step.set] = parse(step.value)
    else if (!isDictionary(options.paths)) return false
    else if ('path' in step) Object.assign(options.paths, written(step.path))
    else {
      const [index, item] = step.target
      const key = entries[index]?.key
      if (key === undefined || applied.get(key) !== index) continue
      if (item < 0) options.paths[key] = parse(step.value)
      else (options.paths[key] as unknown[])[item] = parse(step.value)
    }
  }
  return same(got, meant)
}

/**
 * The steps that make the settings of a scene's own tsconfig.json ones that TypeScript 7 accepts, in the order
 * they are made. Only what that file sets is deleted or rewritten, because the creator's editor reads it. What a
 * file it extends sets is never answered with a line in the scene's file: the type check gets a configuration
 * without it (see effectiveConfig).
 * - "baseUrl" and the "paths" targets that need it are corrected when both are the scene's own; when a file the
 *   scene extends has one of the two, the file keeps them, since no edit would mean the same to every compiler.
 *   So do they when the chain is not complete, as before the package of an extended file is installed: the file
 *   that is not read may have one of the two.
 * - Where "baseUrl" goes, a "paths" entry `"*"` for its folder is written, whatever the sources import: a bare
 *   name that "baseUrl" resolved keeps resolving. A `"*"` the file already has is kept as it is, since the names
 *   it matches never reached "baseUrl". A "paths" the file sets to null gets the object with that entry in the
 *   place of null. The entry is written from the folder of the file, and from the root when "baseUrl" starts at
 *   one (see rootedTarget).
 * - "moduleResolution": "node" becomes "bundler", with the two settings that keep "node" behaviour, when "module"
 *   is one that the compilers before TypeScript 7 accept with "bundler"; otherwise the file keeps it, so that the
 *   SDK the scene was written for still builds it.
 * - A setting the file gives twice is deleted as many times, in one step.
 * - "moduleResolution" and "module" count when they are strings: any other value is the compiler's to report.
 */
async function correctionSteps(fs: Fs, tsconfig: string, text: string): Promise<Step[]> {
  const { files, settings, complete, reason } = await readConfig(fs, tsconfig, text)
  const own = files.find((each) => each.file === tsconfig)?.options
  if (!own) throw new Unread(reason)
  const written = member(syntaxTree(text), 'compilerOptions')?.value
  const sets = (option: string) => (own[option] ?? null) !== null
  // what applies, and what would once the scene's file does not set it, comes from a file the scene extends
  const extended = (option: string) => {
    const applied = settings.get(option)
    if ((applied?.value ?? null) !== null && applied!.file !== tsconfig) return true
    return files.some((each) => each.file !== tsconfig && (each.options[option] ?? null) !== null) && sets(option)
  }
  const steps: Step[] = []

  const alone = complete && !extended('baseUrl') && !(extended('paths') && !sets('paths'))
  const root = path.dirname(tsconfig)
  const base = alone && sets('baseUrl') ? baseUrlFolder(root, settings) : undefined
  // the entry that stands for the names "baseUrl" resolved
  const far = rootedBaseUrl(settings)
  const star: [string, string[]] | undefined =
    base === undefined
      ? undefined
      : ['*', [far === undefined ? relativeTarget(root, path.join(base, '*')) : rootedTarget(far, '*')]]
  // these are found with baseUrl, which the steps below take away
  const replacements = new Map(pathsReplacements(root, settings).map((each) => [each.target, each.replacement]))

  // a "paths" that the file sets to null: the object is written in its place, after "baseUrl" goes
  const cleared = !sets('paths') && count(written, 'paths') > 0
  if (star && !sets('paths') && !cleared) steps.push({ replace: 'baseUrl', by: `"paths": ${pathsObject([star])}` })
  else if (star) steps.push({ remove: 'baseUrl' })
  for (const option of [...REMOVED_OPTIONS.filter((each) => each !== 'baseUrl'), ...UNKNOWN_OPTIONS]) {
    if (sets(option)) steps.push({ remove: option })
  }
  if (NODE_RESOLUTION.test(word(own.moduleResolution)) && ES_MODULE.test(word(settings.get('module')?.value))) {
    steps.push({ set: 'moduleResolution', value: '"bundler"' })
    for (const option of AS_NODE) {
      if (own[option] === undefined) steps.push({ set: option, value: 'false' })
    }
  }
  if (alone && sets('paths')) {
    const entries = member(written, 'paths')?.value.members ?? []
    entries.forEach((entry, index) =>
      (entry.value.items ?? [entry.value]).forEach((target, item) => {
        const replacement = typeof target.value === 'string' && replacements.get(target.value)
        if (replacement) {
          steps.push({ target: [index, entry.value.items ? item : -1], value: JSON.stringify(replacement) })
        }
      })
    )
    if (star && !entries.some((entry) => entry.key === '*')) steps.push({ path: pathsEntry(star) })
  } else if (star && cleared) steps.push({ set: 'paths', value: pathsObject([star]) })

  return steps
}

// the scene's own tsconfig.json as TypeScript 7 accepts it: see tsconfigCorrection
type Correction = { corrected: string; edits: (TsconfigEdit & Change)[]; original: string }

/**
 * The scene's own tsconfig.json as TypeScript 7 accepts it, with one edit for each change. The rest of the
 * file is kept as it is: comments, trailing commas, indentation and line endings. Nothing when the file needs
 * no edit, or when it is left to the type checker, which reports a file it cannot read: `left` is then told why.
 * The edits are made to the text; the result is then parsed and compared with what the steps mean (see
 * stepsHold), and a result that says anything else is not given. `original` is the text the edits were made to.
 */
export async function tsconfigCorrection(
  fs: Fs,
  tsconfig: string,
  left?: (reason: string) => void
): Promise<Correction | undefined> {
  let text: string
  try {
    text = await readText(fs, tsconfig)
  } catch (error) {
    if (!(error instanceof Unread) && !isSystemError(error)) throw error
    left?.(error.message)
    return undefined
  }
  const original = text
  const edits: (TsconfigEdit & Change)[] = []
  try {
    const steps = await correctionSteps(fs, tsconfig, text)
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index]
      let made: { text: string; changes: Change[] }
      if ('target' in step) {
        // the targets that follow one another are written together
        const targets = steps.slice(index).findIndex((each) => !('target' in each))
        const together = steps.slice(index, targets === -1 ? steps.length : index + targets) as TargetStep[]
        made = applyTargets(text, together)
        index += together.length - 1
      } else made = applyStep(text, step)
      text = made.text
      edits.push(...made.changes.map((change) => ({ file: tsconfig, ...change })))
    }
    if (steps.length && !stepsHold(original, text, steps)) {
      throw new Unread('the edits would leave other settings than the ones they are for')
    }
  } catch (error) {
    if (!(error instanceof Unread)) throw error
    left?.(error.message)
    return undefined
  }
  return text === original ? undefined : { corrected: text, edits, original }
}

/**
 * A file to write and then rename to `file`, in the same folder. Its name has a part nobody can tell in advance
 * and it is made by this call alone (`flag: 'wx'`): a file or a link that is already there under that name is
 * never written to.
 */
async function writeTemporary(fs: Fs, file: string, text: string, mode?: number) {
  const name = `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`
  const temporary = path.join(path.dirname(file), name)
  await fs.writeFile(temporary, text, { mode, flag: 'wx' })
  return temporary
}

// why a file is not the scene's own to write
const NOT_OWN = "the file is outside the scene's folder or under node_modules"
// why a file that was read is not written: the creator, or an editor, saved it meanwhile
const CHANGED = 'the file changed while its edits were made'

/**
 * Writes the scene's own tsconfig.json through a temporary file and a rename, so that a write that fails
 * leaves the file as it was. A file that is not the scene's own is never written: one outside the scene's
 * folder, as a link may be, or one under node_modules. Nor is a file that no longer has the text the edits were
 * made to (`original`), read again right before the rename: what was saved meanwhile stays, and the next build
 * corrects it. Returns why the file was not written, if so.
 */
async function writeTsconfig(
  fs: Fs,
  tsconfig: string,
  project: string,
  original: string,
  text: string
): Promise<string | undefined> {
  try {
    const [file, folder] = await Promise.all([fs.realpath(tsconfig), fs.realpath(project)])
    const inside = path.relative(folder, file)
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return NOT_OWN
    if (file.split(path.sep).includes('node_modules')) return NOT_OWN
    // a rename replaces a file that is read-only: the person who made it so is asked first
    await fs.access(file, constants.W_OK)
    const { mode } = await fs.stat(file)
    const temporary = await writeTemporary(fs, file, text, mode)
    try {
      await fs.chmod(temporary, mode).catch(() => {})
      if (!(await fs.readFile(file)).equals(Buffer.from(original, 'utf-8'))) {
        await fs.rm(temporary, { force: true }).catch(() => {})
        return CHANGED
      }
      await fs.rename(temporary, file)
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  } catch (error) {
    // a file or a folder that this user may not write, or that is gone
    if (!isSystemError(error)) throw error
    return error.message
  }
}

// what one edit did, in a few words: the parts of the one line that says the file changed
function editSummary({ from, to, name, into }: Change) {
  const values = { from: from.replace(/\s+/g, ' '), to: to.replace(/\s+/g, ' '), name, into }
  if (!to) return i18next.t('tsconfig.summary.removed', values)
  if (!from) return i18next.t(into ? 'tsconfig.summary.added_to' : 'tsconfig.summary.added', values)
  if (name && !to.startsWith(`"${name}"`)) return i18next.t('tsconfig.summary.replaced', values)
  if (name) return i18next.t('tsconfig.summary.set', { ...values, to: to.slice(to.indexOf(':') + 1).trim() })
  return i18next.t('tsconfig.summary.changed', values)
}

// the parts of the one line, in the order of the edits: a setting that was removed more than once in a row is
// said once, with the number of times
function editSummaries(edits: Change[]) {
  const parts: string[] = []
  for (let index = 0, times = 1; index < edits.length; index += times) {
    const { name, to } = edits[index]
    const again = (each?: Change) => !!each && !to && !each.to && !!name && each.name === name
    for (times = 1; again(edits[index + times]);) times++
    parts.push(times > 1 ? i18next.t('tsconfig.summary.removed_times', { name, times }) : editSummary(edits[index]))
  }
  return parts
}

// one correction of a file at a time: two builds of the same scene may run in one process
const corrections = new Map<string, Promise<unknown>>()

function oneAtATime<T>(tsconfig: string, run: () => Promise<T>): Promise<T> {
  const result = (corrections.get(tsconfig) ?? Promise.resolve()).then(run, run)
  const settled = result
    .catch(() => {})
    .finally(() => {
      if (corrections.get(tsconfig) === settled) corrections.delete(tsconfig)
    })
  corrections.set(tsconfig, settled)
  return result
}

async function correct(components: Components, tsconfig: string, project: string): Promise<void> {
  const { fs, logger } = components
  const file = path.relative(project, tsconfig).split(path.sep).join('/')
  // for the person who asked for the details: why the file keeps its bytes. The build goes on without the edit
  const left = (reason: string) => {
    if (process.env.DEBUG) logger.debug(`${file}: not updated for TypeScript 7 (${reason})`)
  }
  if (process.env[NO_EDIT_VARIABLE] === '1') return
  const correction = await tsconfigCorrection(fs, tsconfig, left)
  if (!correction) return
  // the build goes on: the type check gets a configuration that TypeScript 7 accepts whatever the file says
  const failure = await writeTsconfig(fs, tsconfig, project, correction.original, correction.corrected)
  if (failure !== undefined) {
    left(failure)
    return
  }
  logger.info(i18next.t('tsconfig.updated', { file, changes: editSummaries(correction.edits).join('; ') }))
}

/**
 * Makes the settings of a scene's own tsconfig.json ones that TypeScript 7 accepts (see tsconfigCorrection), and
 * says so in one line, with the path of the file from the scene's folder. A file that needs no edit is not
 * written and nothing is said. A file that cannot be written is left as it is, and nothing is said either: the
 * build does not depend on the edit. With NO_EDIT_VARIABLE set to `1` the file is left too, whatever command asks.
 */
export function correctTsconfig(components: Components, tsconfig: string, project = path.dirname(tsconfig)) {
  return oneAtATime(tsconfig, () => correct(components, tsconfig, project))
}

// the scene's folder for what its tools write for themselves, and the ignore file that keeps it out of the
// scene's repository: the folder and the bytes are those of dcl-scene-cli
const CACHE_FOLDER = '.dcl-cache'
const CACHE_IGNORE = '*\n'

/**
 * Where the configuration of the type check is written: a folder of the scene that is not `node_modules`, so
 * that it is there whether the scene's packages are installed in the scene or in a folder above it, and that
 * writing it never makes a `node_modules`, which would say that the packages are installed.
 */
export const effectiveFile = (project: string) => path.join(project, CACHE_FOLDER, 'sdk-commands', 'tsconfig.json')

const posix = (file: string) => file.split(path.sep).join('/')

/**
 * Makes the folders below `first` down to `folder`, and says whether each one is a folder of its own. A link in
 * the place of one, as a scene's repository may ship, would take what is written there to another place:
 * nothing is made or written past it. `first` is the scene's folder, which is never made, and which the person
 * may reach through a link: it is a folder wherever its name leads.
 */
async function ownFolder(fs: Fs, first: string, folder: string) {
  if (!(await fs.stat(first).catch(() => undefined))?.isDirectory()) return false
  let at = first
  for (const part of path.relative(first, folder).split(path.sep)) {
    at = path.join(at, part)
    await fs.mkdir(at).catch(() => {})
    const stat = await fs.lstat(at).catch(() => undefined)
    if (!stat?.isDirectory()) return false
  }
  return true
}

/**
 * The folder of effectiveFile, made when it is not there, with an ignore file that this call alone makes: one
 * that is there, or a link under that name, is left as it is. False when the folder is not the scene's own.
 */
async function cacheFolder(fs: Fs, project: string, folder: string) {
  if (!(await ownFolder(fs, project, folder))) return false
  const ignore = path.join(project, CACHE_FOLDER, '.gitignore')
  if (!(await fs.lstat(ignore).catch(() => undefined))) {
    await fs.writeFile(ignore, CACHE_IGNORE, { flag: 'wx' }).catch(() => {})
  }
  return true
}

// a JSON object that has no member until one is written: a name such as `__proto__` is a member like any other
const dictionary = (): Dictionary => Object.create(null)

/**
 * The configuration that TypeScript 7 and the bundler read for a scene, from what its tsconfig.json and the files
 * it extends say (`chain`, of readConfig): every setting of the chain in one object with no "extends", each file
 * and folder as an absolute path, and without what TypeScript 7 rejects or reads another way than the compiler
 * the scene was written for:
 * - a removed option, or one it does not know, is left out;
 * - "moduleResolution": "node" is "bundler" with "resolvePackageJsonExports" and "resolvePackageJsonImports"
 *   false, which finds a file of a package by its path as "node" did;
 * - "strict" is false when no file sets it, as it was before TypeScript 7;
 * - "paths" targets point where they did with "baseUrl", and "*" stands for the names that "baseUrl" resolved,
 *   unless "paths" has a "*" entry: the names it matches never reached "baseUrl", and the correction of the
 *   scene's file keeps that entry as it is too.
 * `neutral` says that one of these applied, or that a file of the chain is not plain (see readConfig): when none
 * did, the scene's own file means the same.
 */
function effectiveConfig(tsconfig: string, chain: Awaited<ReturnType<typeof readConfig>>) {
  const { files, settings } = chain
  const root = path.dirname(tsconfig)
  // a file or a glob, from the folder of the file of the chain that names it
  const absolute = (file: string, value: unknown) =>
    typeof value !== 'string' ? value : posix(located(root, file, value))
  const list = (file: string, value: unknown) => [value].flat().map((each) => absolute(file, each))
  const applies = (option: string) => (settings.get(option)?.value ?? null) !== null

  const options = dictionary()
  for (const [name, { file, value }] of settings) {
    if (value === null) continue
    options[name] = !PATH_OPTIONS.includes(name)
      ? value
      : Array.isArray(value)
        ? list(file, value)
        : absolute(file, value)
  }

  let neutral = !chain.plain
  for (const option of REMOVED_OPTIONS) {
    if (applies(option)) neutral = true
    delete options[option]
  }
  for (const option of UNKNOWN_OPTIONS) {
    if (files.some((each) => (each.options[option] ?? null) !== null)) neutral = true
    delete options[option]
  }
  if (NODE_RESOLUTION.test(word(options.moduleResolution))) {
    neutral = true
    options.moduleResolution = 'bundler'
    for (const option of AS_NODE) options[option] = false
  }
  if (!applies('strict')) {
    neutral = true
    options.strict = false
  }
  if (applies('paths') || applies('baseUrl')) {
    const paths = new Map<string, unknown[]>()
    if (applies('paths')) {
      if (pathsReplacements(root, settings).length) neutral = true
      const base = pathsBase(root, settings)
      for (const [key, targets] of Object.entries(settings.get('paths')!.value as object)) {
        paths.set(
          key,
          [targets].flat().map((target) => absolute(path.join(base, 'tsconfig.json'), target))
        )
      }
    }
    const baseUrl = baseUrlFolder(root, settings)
    if (baseUrl !== undefined && !paths.has('*')) paths.set('*', [posix(path.join(baseUrl, '*'))])
    const written = dictionary()
    for (const [key, targets] of paths) written[key] = targets
    options.paths = written
  }
  if (!applies('rootDir') && OUTPUT_OPTIONS.some(applies)) options.rootDir = posix(root)

  // "files", "include" and "exclude" are those of the nearest file of the chain that has them
  const nearest = (name: string) => [...files].reverse().find((each) => each.config[name] !== undefined)
  const [named, included, excluded] = ['files', 'include', 'exclude'].map(nearest)
  const config: Record<string, unknown> = { compilerOptions: options }
  if (named) config.files = list(named.file, named.config.files)
  if (included) config.include = list(included.file, included.config.include)
  else if (!named) config.include = [posix(path.join(root, '**', '*'))]
  config.exclude = excluded
    ? list(excluded.file, excluded.config.exclude)
    : [
        ...['node_modules', 'bower_components', 'jspm_packages'].map((each) => posix(path.join(root, each))),
        ...['outDir', 'declarationDir'].filter(applies).map((each) => options[each])
      ]
  const own = files[files.length - 1].config
  if (Array.isArray(own.references)) {
    // an item that is not an object with a "path" is the compiler's to report: it is written as it is
    config.references = own.references.map((each: unknown) => {
      if (!isDictionary(each) || typeof each.path !== 'string') return each
      const reference = dictionary()
      for (const [name, value] of Object.entries(each)) reference[name] = value
      reference.path = absolute(tsconfig, each.path)
      return reference
    })
  }
  if (own.watchOptions !== undefined) config.watchOptions = own.watchOptions
  return { config, neutral }
}

// whether `file` already holds `text`: only a file of its own (no link, no device) of that length is read
async function holds(fs: Fs, file: string, text: string) {
  const entry = await fs.lstat(file).catch(() => undefined)
  if (!entry?.isFile() || entry.size !== Buffer.byteLength(text)) return false
  return (await fs.readFile(file, 'utf-8')) === text
}

/**
 * The tsconfig file that the type checker and the bundler read for a scene. It is the scene's own tsconfig.json
 * when TypeScript 7 reads it as the compiler the scene was written for did. Otherwise it is a file this tool
 * writes in the scene's `.dcl-cache` folder (see effectiveFile), with the configuration of effectiveConfig: no
 * other file of the scene changes, nothing is said, and the scene builds. `always` asks for that file whatever
 * the settings, for a build that goes on watching: the compiler and the bundler then keep reading one file while
 * the settings change. A chain that is not read to its end, or a cache folder that cannot be written or is a
 * link, leaves the scene's own file, and `reason` says why: the type checker reports what is wrong with it.
 */
async function effectiveFileFor(
  fs: Fs,
  tsconfig: string,
  project: string,
  always: boolean
): Promise<{ config: string; reason?: string }> {
  const chain = await readConfig(fs, tsconfig)
  if (!chain.complete || !chain.files.length) return { config: tsconfig, reason: chain.reason }
  const { config, neutral } = effectiveConfig(tsconfig, chain)
  if (!neutral && !always) return { config: tsconfig }
  const file = effectiveFile(project)
  const text = `// ${i18next.t('tsconfig.generated', { tsconfig: posix(tsconfig) })}\n${JSON.stringify(config, null, 2)}\n`
  try {
    if (!(await cacheFolder(fs, project, path.dirname(file)))) {
      return { config: tsconfig, reason: `${path.dirname(file)} is not a folder of the scene` }
    }
    if (!(await holds(fs, file, text))) {
      // through a rename: a compiler that watches the file never reads half of it, and a link under that name
      // is replaced, never written through
      const temporary = await writeTemporary(fs, file, text)
      await fs.rename(temporary, file).catch(async (error) => {
        await fs.rm(temporary, { force: true }).catch(() => {})
        throw error
      })
    }
  } catch (error) {
    if (!isSystemError(error)) throw error
    return { config: tsconfig, reason: error.message }
  }
  return { config: file }
}

/**
 * Set to `1`, it is `--no-tsconfig-edit` for every command of this process that corrects the file, `init`
 * included: dcl-scene-cli sets it for a scene's build script, and reads it too.
 */
export const NO_EDIT_VARIABLE = 'DCL_NO_TSCONFIG_EDIT'

export type PrepareOptions = {
  // the scene's folder: the folder of the tsconfig.json when not given
  project?: string
  // write the configuration whatever the settings, for a build that goes on watching (see effectiveFileFor)
  always?: boolean
  // false leaves the scene's own file as it is (`--no-tsconfig-edit`)
  edit?: boolean
}

/**
 * What every build does with a scene's tsconfig.json before it reads it: corrects the scene's own file (see
 * correctTsconfig), then gives the file that the type checker and the bundler read (see effectiveFileFor).
 * With `edit` false, or with NO_EDIT_VARIABLE set to `1`, the scene's file is not corrected, and nothing is said
 * of it: the build reads the same configuration as for a file that cannot be written.
 */
export function prepareTsconfig(
  components: Components,
  tsconfig: string,
  { project = path.dirname(tsconfig), always = false, edit = true }: PrepareOptions = {}
): Promise<{ config: string }> {
  const edits = edit && process.env[NO_EDIT_VARIABLE] !== '1'
  return oneAtATime(tsconfig, async () => {
    if (edits) await correct(components, tsconfig, project)
    const { config, reason } = await effectiveFileFor(components.fs, tsconfig, project, always)
    if (edits && reason !== undefined && process.env.DEBUG) {
      const file = posix(path.relative(project, tsconfig))
      components.logger.debug(`${file}: the compiler reads this file as it is (${reason})`)
    }
    return { config }
  })
}
