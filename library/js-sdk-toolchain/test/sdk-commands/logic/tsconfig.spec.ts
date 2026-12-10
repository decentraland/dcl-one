import { spawn, spawnSync } from 'child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import i18next from 'i18next'
import os from 'os'
import path from 'path'
import { createFsComponent } from '../../../packages/@dcl/sdk-commands/src/components/fs'
import {
  bundleProject,
  outputLines,
  rebuildFailure,
  refreshTsconfig,
  settingDiagnostic,
  typeCheckerCommand,
  typeCheckerOutput
} from '../../../packages/@dcl/sdk-commands/src/logic/bundle'
import { initLanguage, Language } from '../../../packages/@dcl/sdk-commands/src/logic/lang'
import {
  CHAIN_FILES,
  ExtendsResolver,
  FILE_BYTES,
  NESTED,
  NO_EDIT_VARIABLE,
  correctTsconfig,
  effectiveFile,
  prepareTsconfig,
  stepsHold,
  tsconfigCorrection
} from '../../../packages/@dcl/sdk-commands/src/logic/tsconfig'

// the TypeScript 7.0.2 that the build runs
const tsc = path.join(path.dirname(require.resolve('typescript/package.json')), 'lib', 'tsc.js')

describe('the tsconfig of a scene and TypeScript 7', () => {
  const fs = createFsComponent()
  let scene: string
  let tsconfig: string
  // the file the build writes for the type check when the scene's own file is not enough
  let generated: string

  const lines = (...each: string[]) => each.map((line) => `${line}\n`).join('')
  const said: string[] = []
  const logger = {
    log: (message: string) => said.push(message),
    info: (message: string) => said.push(`info: ${message}`),
    warn: (message: string) => said.push(`warning: ${message}`),
    error: (message: string) => said.push(`error: ${message}`),
    debug: (message: string) => said.push(`debug: ${message}`)
  } as any
  const components = { fs, logger }

  function write(file: string, content: object | string) {
    const target = path.join(scene, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
    return target
  }

  // what the type checker of the build reports for the scene, with the file the build gives it
  function typeCheck(config = tsconfig) {
    const args = [tsc, '-p', path.relative(scene, config), '--noEmit', '--pretty', 'false']
    const result = spawnSync(process.execPath, args, { cwd: scene, encoding: 'utf-8' })
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }

  // every file of the scene that is not under node_modules or the folder of its tools, with its content
  function sceneFiles(folder = scene): Record<string, string> {
    return Object.fromEntries(
      readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.name !== 'node_modules' && entry.name !== '.dcl-cache')
        .flatMap((entry) => {
          const file = path.join(folder, entry.name)
          return entry.isDirectory()
            ? Object.entries(sceneFiles(file))
            : [[path.relative(scene, file), readFileSync(file, 'utf-8')]]
        })
    )
  }

  // a value of the configuration with each path written from the scene's folder; a path that starts at a root
  // is without the drive Windows puts in front of it
  function fromScene(value: any): any {
    if (typeof value === 'string') {
      if (value === scene) return '.'
      return value.startsWith(`${scene}/`)
        ? `./${value.slice(scene.length + 1)}`
        : value.replace(/^[A-Za-z]:(?=\/)/, '')
    }
    if (Array.isArray(value)) return value.map(fromScene)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, fromScene(each)]))
    }
    return value
  }

  // the configuration the build wrote, without the comment of its first line
  const written = () => JSON.parse(readFileSync(generated, 'utf-8').replace(/^\/\/.*\n/, ''))

  // the edits a build makes to the scene's own file, as the fixtures give them: nothing is written
  const editsFor = async (file = tsconfig) =>
    ((await tsconfigCorrection(fs, file))?.edits ?? []).map(({ file, from, to }) => ({ file, from, to }))
  // corrects the scene's own file, and gives the edits that were due
  const corrected = async () => {
    const edits = await editsFor()
    await correctTsconfig(components, tsconfig, scene)
    return edits
  }

  // the file an "extends" value names, for a reader that reads one chain
  const resolveExtends = (reading: typeof fs, from: string, value: string) =>
    new ExtendsResolver(reading).resolve(from, value)

  // the file a build gives the compiler for the scene, with no edit to the scene's own file
  const effectiveTsconfig = async (reading: typeof fs, file: string, project: string, always = false) =>
    (await prepareTsconfig({ fs: reading, logger }, file, { project, always, edit: false })).config

  // the configuration a build that watches writes for the scene as it is, or nothing for a chain the build does
  // not read to its end. What this writes in the scene is removed: the scene is left as it was
  const typeScript7Config = async (reading: typeof fs, file: string) => {
    const project = path.dirname(file)
    const made = [effectiveFile(project), path.dirname(effectiveFile(project)), path.join(project, '.dcl-cache')]
    const there = made.map((each) => existsSync(each))
    const config = await effectiveTsconfig(reading, file, project, true)
    const text = config === file ? undefined : readFileSync(config, 'utf-8')
    made.forEach((each, index) => there[index] || rmSync(each, { recursive: true, force: true }))
    return text === undefined ? undefined : { config: JSON.parse(text.replace(/^\/\/.*\n/, '')) }
  }

  beforeAll(() => initLanguage(Language.EN))

  beforeEach(() => {
    scene = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'scene-tsconfig-')))
    tsconfig = path.join(scene, 'tsconfig.json')
    generated = path.join(scene, '.dcl-cache', 'sdk-commands', 'tsconfig.json')
    said.splice(0)
    delete process.env.DEBUG
    delete process.env[NO_EDIT_VARIABLE]
  })

  afterEach(() => rmSync(scene, { recursive: true, force: true }))

  describe('the shared fixtures', () => {
    // the cases that dcl-scene-cli runs too: test/fixtures/tsconfig-typescript-7/README.md
    const fixtures = path.resolve(__dirname, '../../fixtures/tsconfig-typescript-7')
    const cases = readdirSync(fixtures).filter((name) => existsSync(path.join(fixtures, name, 'input')))

    it('has every case', () => {
      expect(cases.length).toBeGreaterThanOrEqual(38)
      expect(table.length).toBeGreaterThanOrEqual(35)
    })

    it.each(cases)('%s: the file, the edits, what the compiler gets, and a second run', async (name) => {
      const expected = JSON.parse(readFileSync(path.join(fixtures, name, 'expected.json'), 'utf-8'))
      cpSync(path.join(fixtures, name, 'input'), scene, { recursive: true })
      const input = sceneFiles()
      const before = typeCheck()

      // with --no-tsconfig-edit: no edit, no line, and the compiler ends as it does for the corrected file
      process.env.DEBUG = '1'
      const unedited = await prepareTsconfig(components, tsconfig, { project: scene, edit: false })
      delete process.env.DEBUG
      expect([said, sceneFiles()]).toEqual([[], input])
      const uneditedCheck = typeCheck(unedited.config)
      const uneditedOptions = unedited.config === tsconfig ? undefined : written().compilerOptions

      const edits = await editsFor()
      const first = await prepareTsconfig(components, tsconfig, { project: scene })
      expect(readFileSync(tsconfig)).toEqual(readFileSync(path.join(fixtures, name, 'expected', 'tsconfig.json')))
      const effective = await typeScript7Config(fs, tsconfig)
      expect({
        changed: edits.length > 0,
        // one line for a file that changed, with its path from the scene, and nothing for the rest
        line: said.length ? said.join('\n').replace(/^info: /, '') : null,
        edits: edits.map((edit) => ({
          ...edit,
          file: path.relative(scene, edit.file).split(path.sep).join('/')
        })),
        check: effective
          ? { sameAsFile: first.config === tsconfig, compilerOptions: fromScene(effective.config.compilerOptions) }
          : null
      }).toEqual(expected)
      // no other file of the scene changes
      expect(sceneFiles()).toEqual({ ...input, 'tsconfig.json': readFileSync(tsconfig, 'utf-8') })
      expect(readFileSync(tsconfig, 'utf-8') === input['tsconfig.json']).toBe(!expected.changed)
      expect(said.length).toBe(expected.changed ? 1 : 0)

      if (!effective) {
        // a chain the tools do not read to its end: the compiler gets the scene's own file and reports on it
        expect([first.config, unedited.config]).toEqual([tsconfig, tsconfig])
        const reported = typeCheck(first.config)
        expect([reported.status, uneditedCheck.status]).toEqual([1, 1])
        expect(reported.output).toMatch(/^tsconfig\.json\(\d+,\d+\): error TS5\d+: /)
      } else {
        // the compiler reads the scene's own file when it says the same, and the written configuration when not
        expect(first.config).toBe(expected.check.sameAsFile ? tsconfig : generated)
        if (!expected.check.sameAsFile) expect(written()).toEqual(effective.config)
        // with --no-tsconfig-edit the compiler got the same options, from the file as it was
        if (unedited.config !== tsconfig) expect(fromScene(uneditedOptions)).toEqual(expected.check.compilerOptions)
        // TypeScript 7 rejects the input of every case but the clean one, and accepts what the build gives it
        expect([name, before.status === 0]).toEqual([name, !expected.changed && expected.check.sameAsFile])
        expect([name, typeCheck(first.config)]).toEqual([name, { status: 0, output: '' }])
        expect([name, uneditedCheck]).toEqual([name, { status: 0, output: '' }])
      }

      said.splice(0)
      const writeFile = jest.fn()
      const rename = jest.fn()
      const second = await prepareTsconfig({ fs: { ...fs, writeFile, rename }, logger }, tsconfig, { project: scene })
      expect(second).toEqual({ config: first.config })
      expect(writeFile).not.toHaveBeenCalled()
      expect(rename).not.toHaveBeenCalled()
      expect(said).toEqual([])
      expect(readdirSync(scene).filter((file) => file.endsWith('.tmp'))).toEqual([])
      // what the build wrote for itself is in its own folder, which ignores itself
      expect(existsSync(generated)).toBe(first.config === generated || unedited.config === generated)
      if (existsSync(generated)) expect(readFileSync(path.join(scene, '.dcl-cache', '.gitignore'), 'utf-8')).toBe('*\n')
    })

    // the file each "extends" value names: extends.json, which dcl-scene-cli runs too
    const table: {
      name: string
      extends: string
      from?: string
      files: Record<string, object | string | null>
      links?: Record<string, string>
      resolves: string | null
      compiler?: string
    }[] = JSON.parse(readFileSync(path.join(fixtures, 'extends.json'), 'utf-8'))

    it.each(table.map((each) => [each.name, each] as const))('"extends": %s', async (_, each) => {
      // a tsconfig file of the table says which one it is, in a setting the compiler shows
      for (const [file, content] of Object.entries(each.files)) {
        write(file, content ?? { compilerOptions: { types: [file] } })
      }
      for (const [link, target] of Object.entries(each.links ?? {})) {
        mkdirSync(path.dirname(path.join(scene, link)), { recursive: true })
        symlinkSync(target, path.join(scene, link))
      }
      const from = write(each.from ?? 'tsconfig.json', { extends: each.extends, include: ['src'] })
      write(path.join(path.dirname(each.from ?? 'tsconfig.json'), 'src', 'index.ts'), 'export {}\n')

      const found = await resolveExtends(fs, from, each.extends)
      expect(found ? path.relative(scene, found).split(path.sep).join('/') : null).toBe(each.resolves)
      // TypeScript 7.0.2 reads that file
      const shown = spawnSync(process.execPath, [tsc, '--showConfig', '-p', from], { cwd: scene, encoding: 'utf-8' })
      const named = each.compiler ?? each.resolves
      expect(JSON.parse(shown.stdout).compilerOptions?.types).toEqual(named ? [named] : undefined)
      // a file the tools do not name leaves the scene's own file to the compiler
      if (!found) expect(await typeScript7Config(fs, from)).toBeUndefined()
    })

    it('needs the two settings beside "bundler" for an import that the "exports" of a package hides', async () => {
      cpSync(path.join(fixtures, 'module-resolution-node-package-exports', 'input'), scene, { recursive: true })
      await prepareTsconfig(components, tsconfig, { project: scene })
      expect(typeCheck().status).toBe(0)
      const config = JSON.parse(readFileSync(tsconfig, 'utf-8'))
      delete config.compilerOptions.resolvePackageJsonExports
      delete config.compilerOptions.resolvePackageJsonImports
      write('tsconfig.json', config)
      expect(typeCheck().output).toContain("error TS2307: Cannot find module 'pkg/lib/deep'")
    })

    it('needs "strict": false for code that no file of the scene asked to check as strict', async () => {
      cpSync(path.join(fixtures, 'strict-not-set', 'input'), scene, { recursive: true })
      expect(typeCheck().output).toContain("error TS7006: Parameter 'value' implicitly has an 'any' type.")
      const { config } = await prepareTsconfig(components, tsconfig, { project: scene })
      expect(written().compilerOptions).toEqual(expect.objectContaining({ strict: false, strictNullChecks: true }))
      expect(typeCheck(config).status).toBe(0)
    })
  })

  describe("the edits to the scene's own file", () => {
    it('says them in one line, with DEBUG too', async () => {
      const config = lines(
        '{',
        '  "compilerOptions": {',
        '    "module": "esnext",',
        '    "baseUrl": "./src",',
        '    "moduleResolution": "node",',
        '    "paths": { "@lib/*": ["lib/*"] }',
        '  }',
        '}'
      )
      const line =
        'info: tsconfig.json: updated for TypeScript 7 (removed baseUrl; moduleResolution is now "bundler"; ' +
        'added "resolvePackageJsonExports": false; added "resolvePackageJsonImports": false; ' +
        '"lib/*" is now "./src/lib/*"; added "*": ["./src/*"] to paths)'
      for (const debug of [undefined, '1']) {
        said.splice(0)
        write('tsconfig.json', config)
        if (debug) process.env.DEBUG = debug
        await correctTsconfig(components, tsconfig, scene)
        expect(said).toEqual([line])
      }
    })

    it('says that "paths" took the place of baseUrl', async () => {
      write('tsconfig.json', '{ "compilerOptions": { "baseUrl": "." } }')
      await correctTsconfig(components, tsconfig, scene)
      expect(said).toEqual([
        'info: tsconfig.json: updated for TypeScript 7 (replaced baseUrl with "paths": { "*": ["./*"] })'
      ])
    })

    it('goes on with the build after it corrects the file', async () => {
      write('tsconfig.json', { compilerOptions: { baseUrl: '.', downlevelIteration: true } })
      const options = {
        watch: false,
        production: false,
        emitDeclaration: false,
        ignoreComposite: true,
        customEntryPoint: false
      }
      // the build then stops at the next check: this scene has no source file
      await expect(
        bundleProject(components, { ...options, workingDirectory: scene }, {
          main: 'bin/index.js',
          runtimeVersion: '7'
        } as any)
      ).rejects.toEqual(expect.objectContaining({ name: 'BUNDLE_NO_INPUT_FILES' }))
      expect(JSON.parse(readFileSync(tsconfig, 'utf-8'))).toEqual({ compilerOptions: { paths: { '*': ['./*'] } } })
      expect(said).toEqual([
        'info: tsconfig.json: updated for TypeScript 7 (replaced baseUrl with "paths": { "*": ["./*"] }; ' +
          'removed downlevelIteration)'
      ])
    })

    it('leaves "node" in a file whose "module" the compilers before TypeScript 7 reject beside "bundler"', async () => {
      for (const module of ['CommonJS', 'amd', undefined]) {
        const text = JSON.stringify({ compilerOptions: { module, moduleResolution: 'node', strict: true } })
        write('tsconfig.json', text)
        expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: generated })
        expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
        expect(written().compilerOptions).toEqual({
          ...(module && { module }),
          moduleResolution: 'bundler',
          resolvePackageJsonExports: false,
          resolvePackageJsonImports: false,
          strict: true
        })
      }
      expect(said).toEqual([])
    })

    it('reads "module" from a file the scene extends, and keeps a setting the scene has beside "bundler"', async () => {
      write('base.json', { compilerOptions: { module: 'ES2020' } })
      write(
        'tsconfig.json',
        lines(
          '{',
          '  "extends": "./base.json",',
          '  "compilerOptions": {',
          '    "resolvePackageJsonImports": true,',
          '    "moduleResolution": "Node10" // the old one',
          '  }',
          '}'
        )
      )
      await correctTsconfig(components, tsconfig, scene)
      expect(readFileSync(tsconfig, 'utf-8')).toBe(
        lines(
          '{',
          '  "extends": "./base.json",',
          '  "compilerOptions": {',
          '    "resolvePackageJsonImports": true,',
          '    "moduleResolution": "bundler", // the old one',
          '    "resolvePackageJsonExports": false',
          '  }',
          '}'
        )
      )
    })

    it('adds a setting after the only one of an object, and inside an empty "paths"', async () => {
      write('base.json', { compilerOptions: { module: 'esnext' } })
      write(
        'tsconfig.json',
        lines(
          '{',
          '  "extends": "./base.json",',
          '  "compilerOptions": {',
          '    "moduleResolution": "classic"',
          '  }',
          '}'
        )
      )
      await correctTsconfig(components, tsconfig, scene)
      expect(readFileSync(tsconfig, 'utf-8')).toBe(
        lines(
          '{',
          '  "extends": "./base.json",',
          '  "compilerOptions": {',
          '    "moduleResolution": "bundler",',
          '    "resolvePackageJsonExports": false,',
          '    "resolvePackageJsonImports": false',
          '  }',
          '}'
        )
      )
      for (const [empty, filled] of [
        ['{}', '{ "*": ["./*"] }'],
        ['{ /* none yet */ }', '{ "*": ["./*"] /* none yet */ }']
      ]) {
        write('tsconfig.json', `{ "compilerOptions": { "baseUrl": ".", "paths": ${empty} } }`)
        await correctTsconfig(components, tsconfig, scene)
        expect(readFileSync(tsconfig, 'utf-8')).toBe(`{ "compilerOptions": { "paths": ${filled} } }`)
      }
    })

    it('writes "*" for the folder of baseUrl whatever the sources import, and keeps a "*" the file has', async () => {
      const config = (baseUrl: unknown, paths?: object | null) =>
        JSON.stringify({ compilerOptions: { strict: true, baseUrl, ...(paths !== undefined && { paths }) } })
      const written = async (text: string) => {
        write('tsconfig.json', text)
        return (await corrected()).map(({ to }) => to)
      }
      // a scene with no source file at all
      expect(await written(config('.', { exact: ['./src/exact.ts'] }))).toEqual(['', '"*": ["./*"]'])
      expect(await written(config('src'))).toEqual(['"paths": { "*": ["./src/*"] }'])
      expect(await written(config('${configDir}/lib'))).toEqual(['"paths": { "*": ["./lib/*"] }'])
      // a baseUrl that is a node_modules folder
      expect(await written(config('./node_modules', { '@lib/*': ['lib/*'] }))).toEqual([
        '',
        '"./node_modules/lib/*"',
        '"*": ["./node_modules/*"]'
      ])
      // the file's own "*" stays, with its targets where baseUrl put them: the names it matches never reached baseUrl
      expect(await written(config('src', { '*': ['vendor/*'] }))).toEqual(['', '"./src/vendor/*"'])
      expect(JSON.parse(readFileSync(tsconfig, 'utf-8')).compilerOptions.paths).toEqual({ '*': ['./src/vendor/*'] })
      // a baseUrl that names no folder stays where it is
      expect(await written(config(5))).toEqual([])
      expect(readFileSync(tsconfig, 'utf-8')).toBe(config(5))
      // a "paths" that the file clears gets the entry in the place of null
      expect(await written(config('src', null))).toEqual(['', '"paths":{ "*": ["./src/*"] }'])
      expect(JSON.parse(readFileSync(tsconfig, 'utf-8')).compilerOptions).toEqual({
        strict: true,
        paths: { '*': ['./src/*'] }
      })
      // a baseUrl that starts at a root: the targets are written from that root, with `/`, not as a climb to it
      expect(await written(config('/opt/lib'))).toEqual(['"paths": { "*": ["/opt/lib/*"] }'])
      expect(await written(config('/opt/lib/../kit/', { 'a/*': ['a/*', './b/../c/*'], '*': ['all/*'] }))).toEqual([
        '',
        '"/opt/kit/a/*"',
        '"/opt/kit/c/*"',
        '"/opt/kit/all/*"'
      ])
      expect(await written(config('\\opt\\lib', { 'a/*': ['a\\*'] }))).toEqual([
        '',
        '"/opt/lib/a/*"',
        '"*": ["/opt/lib/*"]'
      ])
      // a target that starts at a root, with either slash, names its folder by itself: it stays as it is
      expect(await written(config('src', { 'a/*': ['\\lib\\*', '/lib/*', 'b/*'] }))).toEqual([
        '',
        '"./src/b/*"',
        '"*": ["./src/*"]'
      ])
      // what TypeScript 7 then reads resolves a bare name as baseUrl did
      write('src/index.ts', "import { a } from 'src/dir'\nexport const b: number = a\n")
      write('src/dir/index.ts', 'export const a = 1\n')
      await written(config('.'))
      expect(typeCheck()).toEqual({ status: 0, output: '' })
    })

    it('adds a member after the comments that end a line, and before a comment that anything follows', async () => {
      const options = (line: string) =>
        lines('{', '  "compilerOptions": {', '    "moduleResolution": "node",', line, '  }', '}')
      const added = '    "resolvePackageJsonExports": false,\n    "resolvePackageJsonImports": false'
      const after = async (line: string) => {
        write('tsconfig.json', options(line))
        await corrected()
        return readFileSync(tsconfig, 'utf-8').replace('"node"', '"bundler"')
      }
      // comments and nothing else: the member keeps them
      for (const rest of ['', ' // why', ' /* a */', ' /* a */ /* b */ // c', ' /* a // b */', ' /**/ //']) {
        const line = `    "module": "esnext"${rest}`
        expect(await after(line)).toBe(
          options(`    "module": "esnext",${rest}\n${added}`).replace('"node"', '"bundler"')
        )
        expect(await after(`${line.replace('"esnext"', '"esnext",')}`)).toBe(
          options(`    "module": "esnext",${rest}\n${added},`).replace('"node"', '"bundler"')
        )
      }
      // a comment that goes on in the next line, and a brace after a comment: the member is added before them
      for (const rest of [' /* a', ' /* a */ /* b']) {
        write('tsconfig.json', options(`    "module": "esnext",${rest}\n    */`))
        await corrected()
        expect([rest, readFileSync(tsconfig, 'utf-8')]).toEqual([
          rest,
          options(`    "module": "esnext",\n${added},${rest}\n    */`).replace('"node"', '"bundler"')
        ])
      }
      const braced = (members: string) =>
        lines('{', '  "compilerOptions": {', '    "moduleResolution": "bundler",', `${members} /* a */ }, /* b */`, '}')
      write('tsconfig.json', braced('    "module": "esnext"').replace('"bundler"', '"node"'))
      await corrected()
      expect(readFileSync(tsconfig, 'utf-8')).toBe(braced(`    "module": "esnext",\n${added}`))
    })

    it('gives no file whose settings are not the ones its steps mean', async () => {
      const original = '{ "compilerOptions": { "baseUrl": ".", "paths": { "a": ["a"], "a": ["b"] } }, "include": [] }'
      const steps = [
        { remove: 'baseUrl' },
        { target: [0, 0] as [number, number], value: '"./a"' },
        { target: [1, 0] as [number, number], value: '"./b"' },
        { path: '"*": ["./*"]' }
      ]
      const held = '{ "compilerOptions": { "paths": { "a": ["./a"], "a": ["./b"], "*": ["./*"] } }, "include": [] }'
      expect(stepsHold(original, held, steps)).toBe(true)
      expect(stepsHold(original, held.replace('"include": []', '/* kept */ "include": [],'), steps)).toBe(true)
      const wrong = {
        'the entry beside "paths"':
          '{ "compilerOptions": { "paths": { "a": ["./a"], "a": ["./b"] }, "*": ["./*"] }, "include": [] }',
        'the entry in the root':
          '{ "compilerOptions": { "paths": { "a": ["./a"], "a": ["./b"] } }, "*": ["./*"], "include": [] }',
        'a setting that stays': held.replace('"paths"', '"baseUrl": ".", "paths"'),
        'another value': held.replace('"./b"', '"./c"'),
        'a member less': held.replace(', "include": []', ''),
        'not JSON': held.slice(0, -1)
      }
      for (const [name, text] of Object.entries(wrong))
        expect([name, stepsHold(original, text, steps)]).toEqual([name, false])
      // the two settings beside "bundler" in the root, where an edit that reads a brace as a part of a comment puts them
      const node = '{ "compilerOptions": { "moduleResolution": "node", "module": "esnext" /* a */ }, /* b */\n}'
      const set = [
        { set: 'moduleResolution', value: '"bundler"' },
        { set: 'resolvePackageJsonExports', value: 'false' }
      ]
      const root = node.replace('"node"', '"bundler"').replace('\n}', '\n"resolvePackageJsonExports": false\n}')
      expect(stepsHold(node, root, set)).toBe(false)
      write('tsconfig.json', node)
      await corrected()
      expect(readFileSync(tsconfig, 'utf-8')).toBe(
        node
          .replace('"node"', '"bundler"')
          .replace('"esnext"', '"esnext", "resolvePackageJsonExports": false, "resolvePackageJsonImports": false')
      )
    })

    it('leaves a "moduleResolution" or a "module" that is not a string to the compiler', async () => {
      const options = [
        { moduleResolution: ['node'], module: 'esnext' },
        { moduleResolution: 'node', module: ['esnext'] },
        { moduleResolution: { node: true }, module: 'esnext' }
      ]
      for (const compilerOptions of options) {
        const text = JSON.stringify({ compilerOptions: { strict: true, ...compilerOptions } })
        write('tsconfig.json', text)
        expect(await corrected()).toEqual([])
        expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
      }
      // the value reaches the compiler as it is: it has no "bundler" to take its place
      write('tsconfig.json', { compilerOptions: { moduleResolution: ['node'], strict: true } })
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(tsconfig)
      expect((await typeScript7Config(fs, tsconfig))!.config.compilerOptions).toEqual({
        moduleResolution: ['node'],
        strict: true
      })
    })

    it('leaves baseUrl and "paths" in the file when a file the scene extends has one of the two', async () => {
      const cases = [
        // its baseUrl would apply once the scene's own is gone
        [{ baseUrl: './src' }, { baseUrl: '.', paths: { 'a/*': ['b/*'] } }],
        // its baseUrl is the one the scene's "paths" start from
        [{ baseUrl: './src' }, { paths: { 'a/*': ['b/*'] } }],
        // its "paths" start from the scene's baseUrl
        [{ paths: { 'a/*': ['b/*'] } }, { baseUrl: './src' }]
      ]
      for (const [base, own] of cases) {
        write('base.json', { compilerOptions: { strict: true, ...base } })
        const text = JSON.stringify({ extends: './base.json', compilerOptions: own })
        write('tsconfig.json', text)
        expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: generated })
        expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
        expect(written().compilerOptions.baseUrl).toBeUndefined()
        expect(typeCheck(generated).output).not.toContain('error TS5')
      }
      expect(said).toEqual([])
    })

    it('corrects the scene\'s baseUrl and "paths" when they replace or clear those of a file it extends', async () => {
      write('base.json', { compilerOptions: { strict: true, baseUrl: './other', paths: { 'x/*': ['y/*'] } } })
      write('tsconfig.json', { extends: './base.json', compilerOptions: { baseUrl: null, paths: { 'a/*': ['b/*'] } } })
      expect((await corrected()).map(({ from, to }) => [from, to])).toEqual([['"b/*"', '"./b/*"']])
      write('tsconfig.json', { extends: './base.json', compilerOptions: { baseUrl: null, paths: null } })
      expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: tsconfig })
    })

    it('leaves the file as it was when the rename fails, removes the temporary file, and the build goes on', async () => {
      const text = JSON.stringify({ compilerOptions: { baseUrl: '.', strict: true } })
      write('tsconfig.json', text)
      write('src/index.ts', 'export {}\n')
      const rename = jest.fn((from: string, to: string) =>
        to === tsconfig
          ? Promise.reject(Object.assign(new Error('EBUSY: the file is in use'), { code: 'EBUSY' }))
          : fs.rename(from, to)
      )
      const failing = { fs: { ...fs, rename }, logger }
      const { config } = await prepareTsconfig(failing, tsconfig, { project: scene })
      expect(rename).toHaveBeenCalledWith(expect.stringMatching(/[\\/]\.tsconfig\.json\.[0-9a-f]{16}\.tmp$/), tsconfig)
      expect(said).toEqual([])
      expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
      expect(readdirSync(scene).sort()).toEqual(['.dcl-cache', 'src', 'tsconfig.json'])
      // the type check gets a configuration without the setting that could not be deleted
      expect(config).toBe(generated)
      expect(typeCheck(config)).toEqual({ status: 0, output: '' })

      process.env.DEBUG = '1'
      await correctTsconfig(failing, tsconfig, scene)
      expect(said).toEqual(['debug: tsconfig.json: not updated for TypeScript 7 (EBUSY: the file is in use)'])
    })

    it('never writes a tsconfig.json that is not the scene own file', async () => {
      const text = JSON.stringify({ compilerOptions: { baseUrl: '.' } })
      // a link to a file that other projects share
      const shared = write('shared/tsconfig.json', text)
      mkdirSync(path.join(scene, 'project'))
      symlinkSync(shared, path.join(scene, 'project', 'tsconfig.json'))
      await correctTsconfig(components, path.join(scene, 'project', 'tsconfig.json'), path.join(scene, 'project'))
      expect(readFileSync(shared, 'utf-8')).toBe(text)
      // a scene of an installed package
      const installed = write('node_modules/pkg/tsconfig.json', text)
      await correctTsconfig(components, installed, path.dirname(installed))
      expect(readFileSync(installed, 'utf-8')).toBe(text)
      expect(said).toEqual([])
      process.env.DEBUG = '1'
      await correctTsconfig(components, installed)
      expect(said).toEqual([
        "debug: tsconfig.json: not updated for TypeScript 7 (the file is outside the scene's folder or under node_modules)"
      ])
    })

    it('writes through a link to a file of the scene, and keeps the link and the mode of the file', async () => {
      const real = write(
        'config/tsconfig.scene.json',
        JSON.stringify({ compilerOptions: { downlevelIteration: true } })
      )
      chmodSync(real, 0o664)
      symlinkSync(real, tsconfig)
      expect((await corrected()).length).toBe(1)
      expect(lstatSync(tsconfig).isSymbolicLink()).toBe(true)
      expect(readFileSync(real, 'utf-8')).toBe('{"compilerOptions":{}}')
      expect(statSync(real).mode & 0o777).toBe(0o664)
    })

    it('leaves baseUrl and "paths" in the file while a file the scene extends is not installed', async () => {
      const text = lines(
        '{',
        '  "extends": "@dcl/sdk/types/tsconfig.ecs7.json",',
        '  "compilerOptions": {',
        '    "baseUrl": ".",',
        '    "downlevelIteration": true,',
        '    "paths": { "@lib/*": ["src/lib/*"] }',
        '  }',
        '}'
      )
      write('tsconfig.json', text)
      // the edits that do not depend on the file that is not there
      expect((await corrected()).map(({ from, to }) => [from, to])).toEqual([['"downlevelIteration": true', '']])
      expect(readFileSync(tsconfig, 'utf-8')).toBe(text.replace('    "downlevelIteration": true,\n', ''))
      expect(await corrected()).toEqual([])

      // once it is installed: it has neither of the two, so they are the scene's own to correct
      write('node_modules/@dcl/sdk/types/tsconfig.ecs7.json', { compilerOptions: { module: 'esnext', strict: true } })
      expect((await corrected()).map(({ from, to }) => [from, to])).toEqual([
        ['"baseUrl": "."', ''],
        ['"src/lib/*"', '"./src/lib/*"'],
        ['', '"*": ["./*"]']
      ])
    })

    it('leaves a file that TypeScript 7 accepts untouched', async () => {
      const clean = lines('{', '  "compilerOptions": { "strict": true, "paths": { "a/*": ["./b/*"] } }', '}')
      write('tsconfig.json', clean)
      const { mtimeMs } = statSync(tsconfig)
      const writeFile = jest.fn()
      const rename = jest.fn()
      const reading = { fs: { ...fs, writeFile, rename }, logger }
      expect(await prepareTsconfig(reading, tsconfig)).toEqual({ config: tsconfig })
      expect(writeFile).not.toHaveBeenCalled()
      expect(rename).not.toHaveBeenCalled()
      expect(statSync(tsconfig).mtimeMs).toBe(mtimeMs)
      expect(readdirSync(scene)).toEqual(['tsconfig.json'])
      expect(said).toEqual([])
    })

    it('leaves a missing or broken file, and a cleared setting, to the type checker', async () => {
      expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: tsconfig })
      write('tsconfig.json', {
        compilerOptions: { strict: true, baseUrl: null, paths: null, downlevelIteration: null }
      })
      expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: tsconfig })
      for (const broken of ['{ "compilerOptions": { "baseUrl": "." ', 'null', '{ "compilerOptions": [] }']) {
        write('tsconfig.json', broken)
        expect(await corrected()).toEqual([])
        expect(readFileSync(tsconfig, 'utf-8')).toBe(broken)
      }
      // a value of another shape than the compiler takes is the compiler's to report, on the file as it is
      const shapes = [
        '[]',
        '{ "compilerOptions": "strict" }',
        '{ "compilerOptions": { "baseUrl": ".", "paths": [], "downlevelIteration": true } }',
        '{ "compilerOptions": { "baseUrl": ".", "paths": "src/*" } }'
      ]
      for (const text of shapes) {
        write('tsconfig.json', text)
        expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: tsconfig })
        expect(await typeScript7Config(fs, tsconfig)).toBeUndefined()
        expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
        expect(typeCheck().output).toMatch(/error TS5(024|092): /)
      }
      expect(said).toEqual([])
      // DEBUG says why the file got no edit, and why the compiler reads it as it is
      process.env.DEBUG = '1'
      await prepareTsconfig(components, tsconfig, { project: scene })
      const reason = `${tsconfig}: "paths" is not an object`
      expect(said).toEqual([
        `debug: tsconfig.json: not updated for TypeScript 7 (${reason})`,
        `debug: tsconfig.json: the compiler reads this file as it is (${reason})`
      ])
    })

    it('makes the edits that do not need the rest of the chain when "extends" is not a string', async () => {
      for (const named of [null, 5, ['./base.json', 5], [['./base.json']]]) {
        write('base.json', { compilerOptions: { module: 'esnext' } })
        write('tsconfig.json', { extends: named, compilerOptions: { baseUrl: '.', downlevelIteration: true } })
        expect((await editsFor()).map(({ from }) => from)).toEqual(['"downlevelIteration": true'])
        const { config } = await prepareTsconfig(components, tsconfig, { project: scene })
        expect(config).toBe(tsconfig)
        expect(JSON.parse(readFileSync(tsconfig, 'utf-8'))).toEqual({
          extends: named,
          compilerOptions: { baseUrl: '.' }
        })
      }
    })

    it('does not catch an error that is not one of a file it reads or writes', async () => {
      write('tsconfig.json', { compilerOptions: { baseUrl: '.' } })
      const fault = new TypeError('a fault of the tool')
      const failing = (member: 'stat' | 'readFile' | 'rename') => ({
        fs: { ...fs, [member]: jest.fn().mockRejectedValue(fault) } as any,
        logger
      })
      for (const member of ['stat', 'readFile', 'rename'] as const) {
        await expect(prepareTsconfig(failing(member), tsconfig, { project: scene })).rejects.toBe(fault)
      }
    })

    it('keeps a byte order mark, comments and trailing commas, and deletes both of two settings with one name', async () => {
      write(
        'tsconfig.json',
        '\uFEFF{ /* "a" */ "compilerOptions": { "baseUrl": ".", "outDir": "// bin", "baseUrl": "src", }, } // end\n'
      )
      expect((await corrected()).map(({ from, to }) => [from, to])).toEqual([
        ['"baseUrl": "src"', '"paths": { "*": ["./src/*"] }'],
        ['"baseUrl": "."', '']
      ])
      expect(readFileSync(tsconfig, 'utf-8')).toBe(
        '\uFEFF{ /* "a" */ "compilerOptions": { "outDir": "// bin", "paths": { "*": ["./src/*"] }, }, } // end\n'
      )
      // every member of that name goes, in one run: the last one first
      write(
        'tsconfig.json',
        '{ "compilerOptions": { "downlevelIteration": true, "strict": true, "downlevelIteration": false, ' +
          '"downlevelIteration": true } }'
      )
      expect((await corrected()).map(({ from }) => from)).toEqual([
        '"downlevelIteration": true',
        '"downlevelIteration": false',
        '"downlevelIteration": true'
      ])
      expect(readFileSync(tsconfig, 'utf-8')).toBe('{ "compilerOptions": { "strict": true } }')
      expect(await corrected()).toEqual([])
      // the line says a setting that went more than once one time, and the others as they are
      expect(said).toEqual([
        'info: tsconfig.json: updated for TypeScript 7 (replaced baseUrl with "paths": { "*": ["./src/*"] }; removed baseUrl)',
        'info: tsconfig.json: updated for TypeScript 7 (removed downlevelIteration (3 times))'
      ])
    })
  })

  describe('the configuration the type checker and the bundler read', () => {
    it("is the scene's own file for the tsconfig files of this @dcl/sdk, and the build reads each one", async () => {
      const types = realpathSync(path.resolve(__dirname, '../../../packages/@dcl/sdk/types'))
      for (const file of ['tsconfig.ecs7.json', 'tsconfig.ecs7.strict.json']) {
        write('tsconfig.json', { extends: path.join(types, file) })
        const read = jest.fn(fs.readFile)
        expect(await effectiveTsconfig({ ...fs, readFile: read as typeof fs.readFile }, tsconfig, scene)).toBe(tsconfig)
        const chain = file === 'tsconfig.ecs7.json' ? [file] : [file, 'tsconfig.ecs7.json']
        expect(read.mock.calls.map(([each]) => each)).toEqual([
          tsconfig,
          ...chain.map((each) => path.join(types, each))
        ])
      }
      // as "node" did, it finds a file of a package whatever the package's "exports" say
      expect(JSON.parse(readFileSync(path.join(types, 'tsconfig.ecs7.json'), 'utf-8')).compilerOptions).toEqual(
        expect.objectContaining({
          moduleResolution: 'bundler',
          resolvePackageJsonExports: false,
          resolvePackageJsonImports: false
        })
      )
    })

    it("is the scene's own file when a file of the chain is missing, cannot be read, or extends itself", async () => {
      write('tsconfig.json', { extends: './missing.json', compilerOptions: { baseUrl: '.' } })
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(tsconfig)
      expect(await typeScript7Config(fs, tsconfig)).toBeUndefined()
      write('broken.json', '{ "compilerOptions": ')
      write('tsconfig.json', { extends: './broken.json' })
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(tsconfig)
      write('tsconfig.json', { extends: './tsconfig.json' })
      expect(await effectiveTsconfig(fs, tsconfig, scene, true)).toBe(tsconfig)
      rmSync(tsconfig)
      expect(await effectiveTsconfig(fs, tsconfig, scene, true)).toBe(tsconfig)
      expect(existsSync(generated)).toBe(false)
    })

    it('reads a file that many files extend once, and keeps the order the compiler gives the settings', async () => {
      // each of the two files of a level extends the two of the next one: 2^30 ways to the last level
      const levels = 30
      for (let level = 0; level < levels; level++) {
        const next = level + 1 < levels ? { extends: [`./a${level + 1}.json`, `./b${level + 1}.json`] } : {}
        write(`chain/a${level}.json`, { ...next, compilerOptions: { jsxImportSource: `a${level}` } })
        write(`chain/b${level}.json`, { ...next, compilerOptions: { types: [`b${level}`] } })
      }
      write('tsconfig.json', { extends: ['./chain/a0.json', './chain/b0.json'], compilerOptions: { strict: true } })
      const read = jest.fn(fs.readFile)
      const effective = await typeScript7Config({ ...fs, readFile: read as typeof fs.readFile }, tsconfig)
      const configs = read.mock.calls.map(([file]) => String(file)).filter((file) => file.endsWith('.json'))
      expect(configs.filter((file) => !file.endsWith('package.json')).length).toBe(2 * levels + 1)
      // of two files of a list the later one overrides, with all that it extends: every b is over every a, and
      // the last a that a b extends is the nearest file that sets "jsxImportSource"
      const options = { jsxImportSource: 'a29', types: ['b0'], strict: true }
      expect(effective!.config.compilerOptions).toEqual(options)
      const shown = spawnSync(process.execPath, [tsc, '--showConfig', '-p', tsconfig], {
        cwd: scene,
        encoding: 'utf-8'
      })
      expect(JSON.parse(shown.stdout).compilerOptions).toEqual(expect.objectContaining(options))
    })

    it('leaves a chain of more files than it reads to the compiler', async () => {
      for (let link = 0; link <= CHAIN_FILES; link++) {
        write(`chain/${link}.json`, link < CHAIN_FILES ? { extends: `./${link + 1}.json` } : {})
      }
      write('tsconfig.json', { extends: './chain/0.json', compilerOptions: { baseUrl: '.' } })
      expect(await typeScript7Config(fs, tsconfig)).toBeUndefined()
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(tsconfig)
      // tsconfig.json, 0.json and the last 126 files of the chain
      write('chain/0.json', { extends: `./${CHAIN_FILES + 1 - 126}.json` })
      expect(await typeScript7Config(fs, tsconfig)).toBeDefined()
    })

    it('reads the package.json of a folder once for a chain, and looks up no more values than it reads files', async () => {
      // the package the files are in has "exports": each value that is no path is compared with its name
      write('package.json', { name: 'scene', exports: {} })
      write('tsconfig.json', { extends: Array.from({ length: 100 }, (_, index) => `missing-${index}`) })
      const read = jest.fn(fs.readFile)
      expect(await effectiveTsconfig({ ...fs, readFile: read as typeof fs.readFile }, tsconfig, scene)).toBe(tsconfig)
      const manifests = read.mock.calls.filter(([file]) => String(file) === path.join(scene, 'package.json'))
      expect(manifests.length).toBe(1)

      // as many values as files are looked up, whether they name a file, one that was read, or none
      write('base.json', { compilerOptions: { strict: true } })
      const values = (count: number) => write('tsconfig.json', { extends: Array(count).fill('./base.json') })
      values(CHAIN_FILES)
      expect((await typeScript7Config(fs, tsconfig))!.config.compilerOptions).toEqual({ strict: true })
      values(CHAIN_FILES + 1)
      expect(await typeScript7Config(fs, tsconfig)).toBeUndefined()
      write('tsconfig.json', { extends: Array.from({ length: 5000 }, (_, index) => `./missing-${index}.json`) })
      const stat = jest.fn(fs.stat)
      expect(await effectiveTsconfig({ ...fs, stat: stat as typeof fs.stat }, tsconfig, scene)).toBe(tsconfig)
      expect(stat.mock.calls.length).toBeLessThan(4 * CHAIN_FILES)
    })

    it("is the scene's own file when the cache folder cannot be written", async () => {
      write('tsconfig.json', { compilerOptions: { baseUrl: '.' } })
      const mkdir = jest.fn().mockRejectedValue(Object.assign(new Error('EROFS'), { code: 'EROFS' }))
      expect(await effectiveTsconfig({ ...fs, mkdir } as any, tsconfig, scene)).toBe(tsconfig)
    })

    it("is the scene's own file when a folder of the cache is a link, and nothing is written past the link", async () => {
      write('tsconfig.json', { compilerOptions: { baseUrl: '.' } })
      const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'scene-outside-')))
      try {
        for (const link of ['.dcl-cache', '.dcl-cache/sdk-commands']) {
          rmSync(path.join(scene, '.dcl-cache'), { recursive: true, force: true })
          mkdirSync(path.dirname(path.join(scene, link)), { recursive: true })
          symlinkSync(outside, path.join(scene, link))
          expect([link, await effectiveTsconfig(fs, tsconfig, scene)]).toEqual([link, tsconfig])
          expect([link, await effectiveTsconfig(fs, tsconfig, scene, true)]).toEqual([link, tsconfig])
          expect([link, readdirSync(outside)]).toEqual([link, []])
        }
        // a real folder again: the file is written
        rmSync(path.join(scene, '.dcl-cache'), { recursive: true, force: true })
        expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(generated)
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    })

    it('writes the configuration for a scene that is reached through a link', async () => {
      write('tsconfig.json', { compilerOptions: { baseUrl: '.', strict: true }, include: ['src'] })
      write('src/index.ts', "import { a } from 'src/a'\nexport const b: number = a\n")
      write('src/a.ts', 'export const a = 1\n')
      const link = `${scene}-link`
      symlinkSync(scene, link)
      try {
        const through = path.join(link, 'tsconfig.json')
        const config = await effectiveTsconfig(fs, through, link)
        expect(config).toBe(path.join(link, '.dcl-cache', 'sdk-commands', 'tsconfig.json'))
        expect(realpathSync(config)).toBe(generated)
        const checked = spawnSync(process.execPath, [tsc, '-p', config, '--noEmit', '--pretty', 'false'], {
          cwd: link,
          encoding: 'utf-8'
        })
        expect([checked.status, checked.stdout]).toEqual([0, ''])
        // the edit of the scene's own file goes through the link too
        await prepareTsconfig(components, through, { project: link })
        expect(JSON.parse(readFileSync(tsconfig, 'utf-8')).compilerOptions).toEqual({
          paths: { '*': ['./*'] },
          strict: true
        })
      } finally {
        rmSync(link)
      }
    })

    it('reads the file it wrote before only when it is a file of its own, of the length it is to have', async () => {
      write('tsconfig.json', { compilerOptions: { baseUrl: '.', strict: true } })
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(generated)
      const text = readFileSync(generated, 'utf-8')
      // a link under its name, even to a file with the same text, is replaced by a file, and never read through
      const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'scene-outside-')))
      try {
        for (const target of [path.join(outside, 'same.json'), '/dev/zero']) {
          writeFileSync(path.join(outside, 'same.json'), text)
          rmSync(generated)
          symlinkSync(target, generated)
          const readFile = jest.fn(fs.readFile)
          const reading = { ...fs, readFile: readFile as typeof fs.readFile }
          expect(await effectiveTsconfig(reading, tsconfig, scene)).toBe(generated)
          expect(readFile.mock.calls.map(([file]) => file)).not.toContain(generated)
          expect(lstatSync(generated).isFile()).toBe(true)
          expect(readFileSync(generated, 'utf-8')).toBe(text)
          expect(readFileSync(path.join(outside, 'same.json'), 'utf-8')).toBe(text)
        }
        // a file of another length is not read either: it is written again
        writeFileSync(generated, `${text}${' '.repeat(FILE_BYTES)}`)
        const readFile = jest.fn(fs.readFile)
        expect(await effectiveTsconfig({ ...fs, readFile: readFile as typeof fs.readFile }, tsconfig, scene)).toBe(
          generated
        )
        expect(readFile.mock.calls.map(([file]) => file)).not.toContain(generated)
        expect(readFileSync(generated, 'utf-8')).toBe(text)
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    })

    it('writes a member named __proto__ as any other, and an odd item of "references" as it is', async () => {
      write(
        'tsconfig.json',
        '{ "compilerOptions": { "strict": true, "__proto__": { "moduleResolution": "node", "strict": null }, ' +
          '"paths": { "__proto__": ["./a"], "b": ["./b"] }, "baseUrl": "." }, ' +
          '"references": ["./a", 5, null, { "path": 7 }, { "path": "./b", "__proto__": { "path": "./c" } }] }'
      )
      const expected =
        `{"compilerOptions":{"strict":true,"__proto__":{"moduleResolution":"node","strict":null},` +
        `"paths":{"__proto__":["${scene}/a"],"b":["${scene}/b"],"*":["${scene}/*"]}},` +
        `"include":["${scene}/**/*"],` +
        `"exclude":["${scene}/node_modules","${scene}/bower_components","${scene}/jspm_packages"],` +
        `"references":["./a",5,null,{"path":7},{"path":"${scene}/b","__proto__":{"path":"./c"}}]}`
      expect(JSON.stringify((await typeScript7Config(fs, tsconfig))!.config)).toBe(expected)
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(generated)
      expect(JSON.stringify(JSON.parse(readFileSync(generated, 'utf-8').replace(/^\/\/.*\n/, '')))).toBe(expected)
    })

    it('writes each file through a temporary one that it alone makes, under a name that is new each time', async () => {
      write('tsconfig.json', { compilerOptions: { baseUrl: '.', strict: true } })
      const writeFile = jest.fn(fs.writeFile)
      const writing = { fs: { ...fs, writeFile: writeFile as typeof fs.writeFile }, logger }
      await prepareTsconfig(writing, tsconfig, { project: scene, always: true })
      write('tsconfig.json', { compilerOptions: { baseUrl: '.', strict: false } })
      await prepareTsconfig(writing, tsconfig, { project: scene, always: true })
      const all = writeFile.mock.calls.map(([file, , options]) => [path.relative(scene, String(file)), options])
      // the ignore file of the folder, made once and by this call alone, then the files
      expect(all[1]).toEqual([path.join('.dcl-cache', '.gitignore'), { flag: 'wx' }])
      expect(readFileSync(path.join(scene, '.dcl-cache', '.gitignore'), 'utf-8')).toBe('*\n')
      const calls = all.filter((_, index) => index !== 1)
      expect(calls.length).toBe(4)
      for (const [file, options] of calls) {
        expect(file).toMatch(/(^|[\\/])\.tsconfig\.json\.[0-9a-f]{16}\.tmp$/)
        expect(options).toEqual(expect.objectContaining({ flag: 'wx' }))
      }
      expect(new Set(calls.map(([file]) => file)).size).toBe(4)
      // a name that is taken is not written to: the write fails and the scene's file stays
      const taken = jest.fn(() => Promise.reject(Object.assign(new Error('EEXIST'), { code: 'EEXIST' })))
      write('tsconfig.json', { compilerOptions: { baseUrl: '.' } })
      const kept = readFileSync(tsconfig, 'utf-8')
      const refused = { fs: { ...fs, writeFile: taken } as any, logger }
      expect(await prepareTsconfig(refused, tsconfig, { project: scene, always: true })).toEqual({ config: tsconfig })
      expect(readFileSync(tsconfig, 'utf-8')).toBe(kept)
    })

    it('is the written file for a build that watches, whatever the settings', async () => {
      write('tsconfig.json', { compilerOptions: { strict: true }, files: ['src/index.ts'] })
      write('src/index.ts', 'export {}\n')
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(tsconfig)
      expect((await prepareTsconfig(components, tsconfig, { project: scene, always: true })).config).toBe(generated)
      expect(readFileSync(generated, 'utf-8')).toMatch(
        new RegExp(`^// Written by @dcl/sdk-commands on every build, .* the settings of ${tsconfig} and of .*\\n\\{`)
      )
      expect(written()).toEqual({
        compilerOptions: { strict: true },
        files: [`${scene}/src/index.ts`],
        exclude: ['node_modules', 'bower_components', 'jspm_packages'].map((each) => `${scene}/${each}`)
      })
      expect(typeCheck(generated)).toEqual({ status: 0, output: '' })
    })

    it('names every file and folder of the chain from where the file that has it is', async () => {
      write('config/base.json', {
        compilerOptions: {
          outDir: '../out',
          typeRoots: ['./types', '${configDir}/types'],
          rootDirs: ['../src', '../generated'],
          tsBuildInfoFile: '${configDir}/.cache/info',
          paths: { 'a/*': ['lib/*', '/abs/*'], b: './lib/b', '*': ['${configDir}/vendor/*'] },
          suppressExcessPropertyErrors: false,
          strict: null
        },
        include: ['../src/**/*', '${configDir}/extra'],
        exclude: ['../src/**/*.spec.ts'],
        references: [{ path: './not-inherited' }],
        watchOptions: { watchFile: 'not-inherited' }
      })
      write('tsconfig.json', {
        extends: './config/base.json',
        compilerOptions: { suppressExcessPropertyErrors: null, jsx: 'react' },
        references: [{ path: './shared', prepend: false }],
        watchOptions: { watchFile: 'useFsEvents' }
      })
      const effective = (await typeScript7Config(fs, tsconfig))!
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(generated)
      expect(fromScene(effective.config)).toEqual({
        compilerOptions: {
          outDir: './out',
          typeRoots: ['./config/types', './types'],
          rootDirs: ['./src', './generated'],
          tsBuildInfoFile: './.cache/info',
          paths: { 'a/*': ['./config/lib/*', '/abs/*'], b: ['./config/lib/b'], '*': ['./vendor/*'] },
          jsx: 'react',
          strict: false,
          rootDir: '.'
        },
        include: ['./src/**/*', './extra'],
        exclude: ['./src/**/*.spec.ts'],
        references: [{ path: './shared', prepend: false }],
        watchOptions: { watchFile: 'useFsEvents' }
      })
    })

    it('gives the output its layout from the scene folder, and keeps a "rootDir" and the default "exclude"', async () => {
      write('tsconfig.json', { compilerOptions: { declarationDir: 'types', baseUrl: 1, references: 1 } })
      expect(fromScene((await typeScript7Config(fs, tsconfig))!.config)).toEqual({
        compilerOptions: { declarationDir: './types', strict: false, paths: {}, references: 1, rootDir: '.' },
        include: ['./**/*'],
        exclude: ['./node_modules', './bower_components', './jspm_packages', './types']
      })
      write('tsconfig.json', { compilerOptions: { composite: true, rootDir: 'src', strict: true }, references: 1 })
      expect(fromScene((await typeScript7Config(fs, tsconfig))!.config).compilerOptions).toEqual({
        composite: true,
        rootDir: './src',
        strict: true
      })
    })

    it('resolves through "*" what baseUrl resolved, and keeps a "*" entry of the chain as it is', async () => {
      write('base.json', { compilerOptions: { strict: true, baseUrl: './src', paths: { '*': ['./src/*', 'lib/*'] } } })
      write('tsconfig.json', { extends: './base.json' })
      // the names "*" matches never reached baseUrl: its folder is not added to the entry
      expect(fromScene((await typeScript7Config(fs, tsconfig))!.config.compilerOptions)).toEqual({
        strict: true,
        paths: { '*': ['./src/src/*', './src/lib/*'] }
      })
      write('base.json', { compilerOptions: { strict: true, baseUrl: './src', paths: { '@lib/*': ['lib/*'] } } })
      expect(fromScene((await typeScript7Config(fs, tsconfig))!.config.compilerOptions)).toEqual({
        strict: true,
        paths: { '@lib/*': ['./src/lib/*'], '*': ['./src/*'] }
      })
      write('base.json', { compilerOptions: { strict: true, baseUrl: '.', paths: { '*': ['./*'] } } })
      expect(fromScene((await typeScript7Config(fs, tsconfig))!.config.compilerOptions)).toEqual({
        strict: true,
        paths: { '*': ['./*'] }
      })
    })
  })

  describe('a path that starts at a root, and a file a strict reader does not take', () => {
    it('writes a path that starts at a root from that root, with either slash', async () => {
      write('tsconfig.json', {
        compilerOptions: {
          strict: true,
          baseUrl: 'src',
          rootDirs: ['\\gen', 'src'],
          paths: { 'a/*': ['\\lib\\*', '/kit/*', '\\lib\\..\\up\\*', 'b/*'] }
        },
        include: ['src', '\\elsewhere\\*.ts']
      })
      const config = fromScene((await typeScript7Config(fs, tsconfig))!.config)
      expect(config.compilerOptions).toEqual({
        strict: true,
        rootDirs: ['/gen', './src'],
        paths: { 'a/*': ['/lib/*', '/kit/*', '/up/*', './src/b/*'], '*': ['./src/*'] }
      })
      expect(config.include).toEqual(['./src', '/elsewhere/*.ts'])
    })

    it('gives the written configuration for a name given twice and for a comment a carriage return ends', async () => {
      const sameAsFile = async (text: string) => {
        writeFileSync(tsconfig, text)
        return (await effectiveTsconfig(fs, tsconfig, scene)) === tsconfig
      }
      expect(await sameAsFile('{ "compilerOptions": { "strict": true, "target": "es2020" } }')).toBe(true)
      // a name given twice in one object, also when one of the two is written with an escape
      expect(await sameAsFile('{ "compilerOptions": { "strict": true, "target": "es2020", "strict": true } }')).toBe(
        false
      )
      expect(await sameAsFile('{ "compilerOptions": { "strict": true, "str\\u0069ct": true } }')).toBe(false)
      expect(await sameAsFile('{ "compilerOptions": { "strict": true }, "exclude": [], "exclude": [] }')).toBe(false)
      // one name in two objects, and one text twice in a list, are not a name given twice
      const apart = '"types": ["a", "a"], "plugins": [{ "name": "a" }, { "name": "a" }], "paths": { "strict": ["./a"] }'
      expect(await sameAsFile(`{ "compilerOptions": { "strict": true, ${apart} } }`)).toBe(true)
      // a `//` comment that a carriage return ends; with a line feed after it, or inside a block comment, it is
      // the end of a line that a strict reader takes
      expect(await sameAsFile('{ // one\r  "compilerOptions": { "strict": true } }')).toBe(false)
      expect(await sameAsFile('{ "compilerOptions": { "strict": true } } // one\r')).toBe(false)
      expect(await sameAsFile('{ // one\r\n  "compilerOptions": { "strict": true } }\r\n')).toBe(true)
      expect(await sameAsFile('{\r  /* one\r */ "compilerOptions": { "strict": true } }\r')).toBe(true)
    })
  })

  describe('a build that is told not to edit the tsconfig (--no-tsconfig-edit)', () => {
    const text = JSON.stringify({ compilerOptions: { baseUrl: '.', downlevelIteration: true, strict: true } })

    it('writes no edit, says nothing, and gives the compiler the configuration without the settings', async () => {
      write('tsconfig.json', text)
      write('src/index.ts', 'export {}\n')
      const writeFile = jest.fn(fs.writeFile)
      const reading = { fs: { ...fs, writeFile: writeFile as typeof fs.writeFile }, logger }
      process.env.DEBUG = '1'
      expect(await prepareTsconfig(reading, tsconfig, { project: scene, edit: false })).toEqual({ config: generated })
      expect(said).toEqual([])
      expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
      // what it wrote is its own: the ignore file of its folder, and the configuration
      expect(writeFile.mock.calls.map(([file]) => path.dirname(String(file)))).toEqual([
        path.join(scene, '.dcl-cache'),
        path.dirname(generated)
      ])
      expect(written().compilerOptions).toEqual({ strict: true, paths: { '*': [`${scene}/*`] } })
      expect(typeCheck(generated)).toEqual({ status: 0, output: '' })
      // a rebuild of a build that watches leaves the file too
      const options = { tsconfig, config: generated, workingDirectory: scene, noTsconfigEdit: true }
      expect(await refreshTsconfig(reading, options)).toBe(generated)
      expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
      expect(said).toEqual([])
      // the variable that dcl-scene-cli sets for a scene's build script is the same option
      delete process.env.DEBUG
      process.env[NO_EDIT_VARIABLE] = '1'
      expect(NO_EDIT_VARIABLE).toBe('DCL_NO_TSCONFIG_EDIT')
      expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: generated })
      expect(await refreshTsconfig(components, { ...options, noTsconfigEdit: false })).toBe(generated)
      expect([readFileSync(tsconfig, 'utf-8'), said]).toEqual([text, []])
      // without either, and with the variable set to anything else, the same call corrects the file
      process.env[NO_EDIT_VARIABLE] = '0'
      expect((await editsFor()).length).toBe(2)
      await prepareTsconfig(components, tsconfig, { project: scene })
      expect(JSON.parse(readFileSync(tsconfig, 'utf-8'))).toEqual({
        compilerOptions: { paths: { '*': ['./*'] }, strict: true }
      })
      expect(said.length).toBe(1)
    })

    it('reaches the build from every command that corrects the file, and init reads the variable', async () => {
      write('tsconfig.json', text)
      const options = { watch: false, production: false, emitDeclaration: false, ignoreComposite: true }
      const project = { ...options, customEntryPoint: false, workingDirectory: scene, noTsconfigEdit: true }
      // the build then stops at the next check: this scene has no source file
      await expect(
        bundleProject(components, project, { main: 'bin/index.js', runtimeVersion: '7' } as any)
      ).rejects.toEqual(expect.objectContaining({ name: 'BUNDLE_NO_INPUT_FILES' }))
      expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
      expect(said).toEqual([])

      const commands = path.resolve(__dirname, '../../../packages/@dcl/sdk-commands/src/commands')
      for (const command of ['build', 'start', 'deploy', 'pack-smart-wearable', 'code-to-composite']) {
        const { args, help } = await import(path.join(commands, command, 'index'))
        expect([command, args['--no-tsconfig-edit']]).toEqual([command, Boolean])
        const shown: string[] = []
        await help({ components: { logger: { log: (message: string) => shown.push(message) } } })
        expect([command, shown.join('\n')]).toEqual([command, expect.stringContaining('--no-tsconfig-edit ')])
      }
      // init has no such option: the variable leaves the file of the scene it makes, as it does for a build
      const init = await import(path.join(commands, 'init', 'index'))
      expect(Object.keys(init.args)).not.toContain('--no-tsconfig-edit')
      process.env[NO_EDIT_VARIABLE] = '1'
      await correctTsconfig(components, tsconfig, scene)
      expect([readFileSync(tsconfig, 'utf-8'), said]).toEqual([text, []])
      delete process.env[NO_EDIT_VARIABLE]
      await correctTsconfig(components, tsconfig, scene)
      expect(said.length).toBe(1)
    })
  })

  describe('a file that would take a build a long time to read', () => {
    // what this process spends on a run, in microseconds, whatever else the machine does: the least of three runs
    const cost = async (run: () => Promise<unknown>) => {
      const runs: number[] = []
      for (let each = 0; each < 3; each++) {
        const start = process.cpuUsage()
        await run()
        const { user, system } = process.cpuUsage(start)
        runs.push(user + system)
      }
      return Math.min(...runs)
    }
    // a reader that takes a text once costs in proportion to its length. Four times the text is then about four
    // times the cost, and sixteen times for a reader that takes the text once for each of its parts
    const inOnePass = async (name: string, run: (size: number) => Promise<unknown>, size: number) => {
      await run(size)
      const [small, large] = [await cost(() => run(size)), await cost(() => run(size * 4))]
      expect([name, large < Math.max(small, 3000) * 10]).toEqual([name, true])
    }

    it('reads a large file that does not end what it opens in one pass', async () => {
      const texts: Record<string, (size: number) => string> = {
        comments: (size) => '/* '.repeat(size / 3),
        strings: (size) => `"${'\\"'.repeat(size / 2)}`,
        commas: (size) => `{ "compilerOptions": { "baseUrl": "." ${', '.repeat(size / 2)}`,
        lines: (size) => '// '.repeat(size / 3)
      }
      for (const [name, text] of Object.entries(texts)) {
        const read = async (size: number) => {
          write('tsconfig.json', text(size))
          expect([name, await prepareTsconfig(components, tsconfig, { project: scene })]).toEqual([
            name,
            { config: tsconfig }
          ])
          expect(statSync(tsconfig).size).toBe(Buffer.byteLength(text(size)))
        }
        await inOnePass(name, read, 60 * 1024)
      }
    })

    it('leaves a chain with a file over the size it reads to the compiler', async () => {
      const filler = `// ${'x'.repeat(FILE_BYTES - 55)}\n`
      write('base.json', `${filler}${' '.repeat(64)}{ "compilerOptions": { "strict": true } }`)
      write('tsconfig.json', { extends: './base.json', compilerOptions: { downlevelIteration: true } })
      expect(await typeScript7Config(fs, tsconfig)).toBeUndefined()
      expect((await prepareTsconfig(components, tsconfig, { project: scene })).config).toBe(tsconfig)
      // the scene's own file over it gets no edit
      const own = `${filler}{ "compilerOptions": { "downlevelIteration": true } }`
      expect(Buffer.byteLength(own)).toBe(FILE_BYTES + 2)
      write('tsconfig.json', own)
      expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: tsconfig })
      expect(readFileSync(tsconfig, 'utf-8')).toBe(own)
      // a file of that size is read
      write('tsconfig.json', own.replace('xx', ''))
      expect(statSync(tsconfig).size).toBe(FILE_BYTES)
      expect((await editsFor()).length).toBe(1)
    })

    it('corrects a file with many targets, many comments or long lines in one reading', async () => {
      const edited = async (text: string) => {
        write('tsconfig.json', text)
        const edits = await corrected()
        expect(() => JSON.parse(readFileSync(tsconfig, 'utf-8').replace(/\/\*.*?\*\//g, ''))).not.toThrow()
        return edits
      }
      // each target of "paths" is one edit
      const targets = (count: number) => Array.from({ length: count }, (_, index) => `lib${index}/*`)
      const config = (count: number) =>
        JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'a/*': targets(count), '*': ['./*'] } } })
      const many = await edited(config(5000))
      expect(many.length).toBe(1 + 5000)
      expect(many[5000]).toEqual({ file: tsconfig, from: '"lib4999/*"', to: '"./lib4999/*"' })
      expect(JSON.parse(readFileSync(tsconfig, 'utf-8')).compilerOptions.paths['a/*'][4999]).toBe('./lib4999/*')
      await inOnePass('targets', (count) => edited(config(count)), 1000)
      // comments after the last setting of a line, which a setting is then added after
      const commented = (count: number) =>
        lines(
          '{',
          '  "compilerOptions": {',
          '    "module": "esnext",',
          `    "moduleResolution": "node"${' /* c */'.repeat(count)} }`,
          '}'
        )
      expect((await edited(commented(40))).map(({ to }) => to)).toEqual([
        '"moduleResolution": "bundler"',
        '"resolvePackageJsonExports": false',
        '"resolvePackageJsonImports": false'
      ])
      expect(readFileSync(tsconfig, 'utf-8')).toBe(
        commented(40).replace(
          `"node"${' /* c */'.repeat(40)} }`,
          `"bundler",\n    "resolvePackageJsonExports": false,\n    "resolvePackageJsonImports": false${' /* c */'.repeat(40)} }`
        )
      )
      await inOnePass('comments', (count) => edited(commented(count)), 2000)
      // a setting the file gives many times: every member of that name goes in one reading
      const repeated = (count: number) =>
        `{ "compilerOptions": {\n${'"downlevelIteration": true, '.repeat(count)}\n"strict": true } }`
      expect((await edited(repeated(3))).map(({ from, to }) => [from, to])).toEqual(
        Array(3).fill(['"downlevelIteration": true', ''])
      )
      expect(readFileSync(tsconfig, 'utf-8')).toBe('{ "compilerOptions": {\n"strict": true } }')
      await inOnePass('a setting given many times', (count) => edited(repeated(count)), 2000)
      // a long run of white space after a setting that is deleted
      const spaced = (size: number) =>
        `{ "compilerOptions": {\n"downlevelIteration": true,${' '.repeat(size)}"strict": true } }`
      expect((await edited(spaced(1024))).map(({ from }) => from)).toEqual(['"downlevelIteration": true'])
      await inOnePass('white space', (size) => edited(spaced(size)), 60 * 1024)
    })

    it('does not read a file nested deeper than it goes', async () => {
      const nested = (depth: number) =>
        `{ "compilerOptions": { "downlevelIteration": true }, "deep": ${'['.repeat(depth)}${']'.repeat(depth)} }`
      write('tsconfig.json', nested(NESTED))
      expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: tsconfig })
      expect(readFileSync(tsconfig, 'utf-8')).toBe(nested(NESTED))
      write('tsconfig.json', `{ "compilerOptions": { "downlevelIteration": true }, "deep": ${'['.repeat(300 * 1024)}`)
      expect(await prepareTsconfig(components, tsconfig, { project: scene })).toEqual({ config: tsconfig })
      // the root is one of them
      write('tsconfig.json', nested(NESTED - 1))
      expect((await editsFor()).length).toBe(1)
    })

    it('reads a package.json that is too large, too deep, not a file or not JSON as one without members', async () => {
      write('tsconfig.json', { extends: 'pkg', compilerOptions: { strict: true } })
      write('node_modules/pkg/tsconfig.json', { compilerOptions: { types: ['own'] } })
      write('node_modules/pkg/named.json', { compilerOptions: { types: ['named'] } })
      const manifest = path.join(scene, 'node_modules', 'pkg', 'package.json')
      const found = async () => path.basename((await resolveExtends(fs, tsconfig, 'pkg')) ?? 'none')
      // the "tsconfig" of a package.json that reads names the file
      writeFileSync(manifest, '{ "tsconfig": "named.json" }')
      expect(await found()).toBe('named.json')
      const unread = {
        large: `{ "tsconfig": "named.json", "filler": "${'x'.repeat(FILE_BYTES)}" }`,
        deep: `{ "tsconfig": "named.json", "deep": ${'['.repeat(NESTED)}${']'.repeat(NESTED)} }`,
        open: '['.repeat(200 * 1024),
        'not JSON': '{ "tsconfig": "named.json", }',
        'not an object': '["tsconfig", "named.json"]'
      }
      for (const [name, text] of Object.entries(unread)) {
        writeFileSync(manifest, text)
        expect([name, await found()]).toEqual([name, 'tsconfig.json'])
      }
      // one that never ends, and a folder under that name
      for (const target of ['/dev/zero', scene]) {
        rmSync(manifest)
        symlinkSync(target, manifest)
        expect([target, await found()]).toEqual([target, 'tsconfig.json'])
      }
      // a pipe nobody writes to: it is not opened
      if (process.platform !== 'win32') {
        rmSync(manifest)
        expect(spawnSync('mkfifo', [manifest]).status).toBe(0)
        expect(await found()).toBe('tsconfig.json')
        expect(await typeScript7Config(fs, tsconfig)).toBeDefined()
        write('piped.json', { extends: './pipe.json' })
        expect(spawnSync('mkfifo', [path.join(scene, 'pipe.json')]).status).toBe(0)
        expect(await typeScript7Config(fs, path.join(scene, 'piped.json'))).toBeUndefined()
      }
      // "exports" may hide the file: the compiler alone names it, and the chain is not read to its end
      rmSync(manifest)
      writeFileSync(manifest, '{ "exports": null, "tsconfig": "named.json" }')
      expect(await found()).toBe('none')
      expect(await typeScript7Config(fs, tsconfig)).toBeUndefined()
    })

    it('reads a comment as white space: the words on its two sides are not one word', async () => {
      for (const word of ['tr/**/ue', 'tr/* a */ue', 'tr// a\nue', 'tru']) {
        const text = `{ "compilerOptions": { "strict": true, "downlevelIteration": ${word} } }`
        write('tsconfig.json', text)
        expect([word, await typeScript7Config(fs, tsconfig)]).toEqual([word, undefined])
        expect([word, await prepareTsconfig(components, tsconfig, { project: scene })]).toEqual([
          word,
          { config: tsconfig }
        ])
        expect(readFileSync(tsconfig, 'utf-8')).toBe(text)
      }
      // a comment between two values keeps them apart, as white space does
      write('tsconfig.json', '{ "compilerOptions": { "strict":/**/true,/**/"downlevelIteration": true } }')
      expect((await corrected()).map(({ from }) => from)).toEqual(['"downlevelIteration": true'])
      expect(readFileSync(tsconfig, 'utf-8')).toBe('{ "compilerOptions": { "strict":/**/true/**/} }')
    })

    it('leaves a file that was saved while its edits were made: the next build corrects it', async () => {
      const text = JSON.stringify({ compilerOptions: { downlevelIteration: true, strict: true } })
      const saved = JSON.stringify({ compilerOptions: { downlevelIteration: true, strict: false } })
      write('tsconfig.json', text)
      // the creator's editor saves the file after the build read it, before the build renames its own over it
      const writeFile = jest.fn(async (...call: Parameters<typeof fs.writeFile>) => {
        await fs.writeFile(...call)
        if (path.dirname(String(call[0])) === scene) writeFileSync(tsconfig, saved)
      })
      const racing = { fs: { ...fs, writeFile: writeFile as typeof fs.writeFile }, logger }
      process.env.DEBUG = '1'
      await correctTsconfig(racing, tsconfig, scene)
      expect(writeFile).toHaveBeenCalledTimes(1)
      expect(readFileSync(tsconfig, 'utf-8')).toBe(saved)
      expect(said).toEqual([
        'debug: tsconfig.json: not updated for TypeScript 7 (the file changed while its edits were made)'
      ])
      expect(readdirSync(scene)).toEqual(['tsconfig.json'])
      // the next build makes the edit, on what was saved
      delete process.env.DEBUG
      said.splice(0)
      expect((await corrected()).length).toBe(1)
      expect(JSON.parse(readFileSync(tsconfig, 'utf-8'))).toEqual({ compilerOptions: { strict: false } })
      expect(said.length).toBe(1)
    })

    it('never makes node_modules: a scene with its packages in a folder above has the written file too', async () => {
      write('base.json', { compilerOptions: { downlevelIteration: true } })
      write('tsconfig.json', { extends: './base.json', compilerOptions: { strict: true } })
      write('src/index.ts', 'export {}\n')
      expect(effectiveFile(scene)).toBe(generated)
      for (const always of [false, true]) {
        expect(await prepareTsconfig(components, tsconfig, { project: scene, always })).toEqual({ config: generated })
        expect(readdirSync(scene).sort()).toEqual(['.dcl-cache', 'base.json', 'src', 'tsconfig.json'])
      }
      expect(readdirSync(path.join(scene, '.dcl-cache')).sort()).toEqual(['.gitignore', 'sdk-commands'])
      expect(readFileSync(path.join(scene, '.dcl-cache', '.gitignore'), 'utf-8')).toBe('*\n')
      expect(typeCheck(generated)).toEqual({ status: 0, output: '' })
      // an ignore file that is there stays as it is
      writeFileSync(path.join(scene, '.dcl-cache', '.gitignore'), 'tsconfig.json\n')
      rmSync(generated)
      expect(await effectiveTsconfig(fs, tsconfig, scene)).toBe(generated)
      expect(readFileSync(path.join(scene, '.dcl-cache', '.gitignore'), 'utf-8')).toBe('tsconfig.json\n')
    })
  })

  describe('the type checker of a build', () => {
    it('is the native compiler, started by itself: stopping it leaves no process', async () => {
      const command = typeCheckerCommand()
      expect(path.basename(command)).toMatch(/^tsc(\.exe)?$/)
      expect(spawnSync(command, ['--version'], { encoding: 'utf-8' }).stdout).toContain('Version 7.0.2')

      write('tsconfig.json', { compilerOptions: { strict: true }, include: ['src'] })
      write('src/index.ts', 'export {}\n')
      const watching = spawn(command, ['-p', 'tsconfig.json', '--noEmit', '--watch'], { cwd: scene })
      const pid = watching.pid!
      await new Promise((resolve) => watching.stdout!.once('data', resolve))
      const closed = new Promise((resolve) => watching.once('close', resolve))
      // the build stops the process it started, which is the compiler
      watching.kill('SIGTERM')
      await closed
      expect(() => process.kill(pid, 0)).toThrow()
    })

    it('takes the compiler only from the node_modules tree that holds typescript, and names the package it misses', () => {
      const platform = `@typescript/typescript-${process.platform}-${process.arch}`
      const native = (modules: string) =>
        write(path.join(modules, platform, 'lib', process.platform === 'win32' ? 'tsc.exe' : 'tsc'), '')
      const tree = 'project/node_modules'
      const typescript = path.join(scene, tree, '.store', 'typescript@7', 'node_modules', 'typescript')
      mkdirSync(typescript, { recursive: true })
      // the package in a node_modules of a folder above the tree is not this installation's: nothing is started
      native('node_modules')
      native('project/packages/node_modules')
      const thrown = (run: () => unknown) => {
        try {
          run()
        } catch (error) {
          return error
        }
      }
      expect(thrown(() => typeCheckerCommand(typescript))).toEqual(
        expect.objectContaining({ name: 'BUNDLE_TYPE_CHECKER_MISSING', message: expect.stringContaining(platform) })
      )
      // in the tree: at its top, beside typescript, and inside it, the nearest first
      const beside = `${tree}/.store/typescript@7/node_modules`
      for (const modules of [tree, beside, `${beside}/typescript/node_modules`]) {
        const command = native(modules)
        expect(typeCheckerCommand(typescript)).toBe(command)
      }
      // a typescript with no node_modules in its path has the package inside it, or not at all
      const linked = path.join(scene, 'linked', 'typescript')
      mkdirSync(linked, { recursive: true })
      expect(thrown(() => typeCheckerCommand(linked))).toEqual(
        expect.objectContaining({ name: 'BUNDLE_TYPE_CHECKER_MISSING' })
      )
      const inside = native('linked/typescript/node_modules')
      expect(typeCheckerCommand(linked)).toBe(inside)
    })

    it('gives each line of the compiler once, and a character that comes in two chunks whole', () => {
      const lines: string[] = []
      const output = outputLines((line) => lines.push(line))
      const bytes = Buffer.from("src/día.ts(1,1): error TS2322: 'ñ' is not 'é'.\nsrc/b.ts(2,2): error\nlast")
      // every cut of the bytes in two chunks, also inside a character
      for (let cut = 0; cut <= bytes.length; cut++) {
        lines.splice(0)
        output.write(bytes.subarray(0, cut))
        output.write(bytes.subarray(cut))
        output.end()
        expect([cut, lines]).toEqual([
          cut,
          ["src/día.ts(1,1): error TS2322: 'ñ' is not 'é'.\n", 'src/b.ts(2,2): error\n', 'last']
        ])
      }
    })

    it('says that the settings of a saved tsconfig do not reach a build that watches, which keeps those it had', async () => {
      const stale = `error: ${i18next.t('tsconfig.watch_stale', { file: 'tsconfig.json' })}`
      expect(stale).toContain('tsconfig.json: its settings do not reach this build, which keeps the settings it had')
      expect(stale).toContain('stop this command and start it again')
      write('tsconfig.json', { compilerOptions: { baseUrl: '.', strict: true } })
      const { config } = await prepareTsconfig(components, tsconfig, { project: scene, always: true })
      expect(config).toBe(generated)
      const before = readFileSync(generated, 'utf-8')
      const options = { tsconfig, config, workingDirectory: scene }
      said.splice(0)

      // a save that reads: nothing to say, and the written file follows it
      write('tsconfig.json', { compilerOptions: { strict: false } })
      expect(await refreshTsconfig(components, options)).toBe(generated)
      expect(said).toEqual([])
      const followed = readFileSync(generated, 'utf-8')
      expect(followed).not.toBe(before)

      // a file saved broken, or one that extends a file that is not there
      for (const broken of ['{ "compilerOptions": { "strict": ', JSON.stringify({ extends: './none.json' })]) {
        write('tsconfig.json', broken)
        expect(await refreshTsconfig(components, options)).toBe(tsconfig)
        expect(said).toEqual([stale])
        expect(readFileSync(generated, 'utf-8')).toBe(followed)
        said.splice(0)
      }

      // the file that cannot be written again
      write('tsconfig.json', { compilerOptions: { strict: true } })
      const writeFile = jest.fn().mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
      expect(await refreshTsconfig({ fs: { ...fs, writeFile } as any, logger }, options)).toBe(tsconfig)
      expect(said).toEqual([stale])
      said.splice(0)

      // a build that reads the scene's own file has the compiler to report it
      write('tsconfig.json', '{')
      expect(await refreshTsconfig(components, { ...options, config: tsconfig })).toBe(tsconfig)
      expect(said).toEqual([])

      // a build that began on a file it could not read, and the file reads now: the compiler and the bundler
      // still read the one they started with
      write('tsconfig.json', { compilerOptions: { strict: true } })
      expect(await refreshTsconfig(components, { ...options, config: tsconfig })).toBe(generated)
      expect(said).toEqual([stale])
    })

    it("names the scene's tsconfig.json wherever the compiler names the configuration the build wrote", async () => {
      const options = { tsconfig, config: generated, workingDirectory: scene }
      const error = "error TS5108: Option 'target=ES5' has been removed. Please remove it from your configuration."
      const written = '.dcl-cache/sdk-commands/tsconfig.json'
      // a diagnostic: the file, without the place it has in the written one
      expect(settingDiagnostic(`${written}(4,15): ${error}\n`, options)).toBe(`tsconfig.json: ${error}\n`)
      expect(
        settingDiagnostic(`\x1b[96m${written}\x1b[0m:\x1b[93m4\x1b[0m:\x1b[93m15\x1b[0m - ${error}`, options)
      ).toBe(`tsconfig.json - ${error}`)
      expect(settingDiagnostic(`${generated}(4,15): ${error}`, options)).toBe(`${tsconfig}: ${error}`)
      // the summary of the errors, and its table
      expect(settingDiagnostic(`Found 2 errors in the same file, starting at: ${written}:11\n`, options)).toBe(
        'Found 2 errors in the same file, starting at: tsconfig.json\n'
      )
      expect(settingDiagnostic(`Found 1 error in ${written}\x1b[90m:11\x1b[0m\n`, options)).toBe(
        'Found 1 error in tsconfig.json\n'
      )
      expect(settingDiagnostic(`     2  ${written}:11\n`, options)).toBe('     2  tsconfig.json\n')
      // a message that quotes the file
      const inputs = (file: string) =>
        `error TS18003: No inputs were found in config file '${file}'. Specified 'include' paths were ` +
        `'["${scene}/**/*"]' and 'exclude' paths were '["${scene}/node_modules"]'.\n`
      expect(settingDiagnostic(inputs(generated), options)).toBe(inputs(tsconfig))
      expect(settingDiagnostic(inputs(written), options)).toBe(inputs('tsconfig.json'))
      // a line about another file, a file whose name only starts or ends as the written one, and any line when
      // the compiler reads the scene's own file
      expect(settingDiagnostic(`src/index.ts(4,15): ${error}`, options)).toBeUndefined()
      expect(settingDiagnostic(`${written}.ts(4,15): ${error}`, options)).toBeUndefined()
      expect(settingDiagnostic(`${written}5(4,15): ${error}`, options)).toBeUndefined()
      expect(settingDiagnostic(`lib/${written}(4,15): ${error}`, options)).toBeUndefined()
      expect(settingDiagnostic(`tsconfig.json(4,15): ${error}`, { ...options, config: tsconfig })).toBeUndefined()
      expect(i18next.t('errors.bundle.tsconfig_setting', { file: 'tsconfig.json' })).toContain(
        'Change them in tsconfig.json'
      )
    })

    it("says what the compiler reports of the written configuration on the scene's file, then what to do, once", async () => {
      write('tsconfig.json', { compilerOptions: { target: 'es5', module: 'amd' } })
      write('src/index.ts', 'export const a: number = "a"\n')
      const { config } = await prepareTsconfig(components, tsconfig, { project: scene })
      expect(config).toBe(generated)
      const command = typeCheckerCommand()
      const advice = `${i18next.t('errors.bundle.tsconfig_setting', { file: 'tsconfig.json' })}\n`
      for (const pretty of ['false', 'true']) {
        const run = spawnSync(command, ['-p', path.relative(scene, config), '--noEmit', '--pretty', pretty], {
          cwd: scene
        })
        const printed: string[] = []
        const output = typeCheckerOutput({ tsconfig, config, workingDirectory: scene }, (text) => printed.push(text))
        // the bytes as they come, in two chunks
        output.write(run.stdout.subarray(0, 100))
        output.write(run.stdout.subarray(100))
        output.end()
        const text = printed.join('')
        expect([pretty, text]).toEqual([pretty, expect.not.stringContaining('.dcl-cache')])
        const separator = pretty === 'true' ? ' - ' : ': '
        const settings = printed.filter((line) => line.startsWith(`tsconfig.json${separator}error TS5`))
        expect([pretty, settings.length >= 2]).toEqual([pretty, true])
        // the advice once, after the last of them: at the end, or before the summary of a colored report, which
        // names the scene's file too
        expect(printed.filter((line) => line === advice).length).toBe(1)
        expect(printed.indexOf(advice)).toBeGreaterThan(printed.lastIndexOf(settings[settings.length - 1]))
        const summary = printed.findIndex((line) =>
          /^Found \d errors in the same file, starting at: tsconfig\.json\n$/.test(line)
        )
        expect([pretty, summary === -1 ? printed.length - 1 : summary - 1]).toEqual([pretty, printed.indexOf(advice)])
      }
      // nothing is added to the output of a compiler that reads the scene's own file
      const printed: string[] = []
      const output = typeCheckerOutput({ tsconfig, config: tsconfig, workingDirectory: scene }, (text) =>
        printed.push(text)
      )
      output.write(Buffer.from('tsconfig.json(3,5): error TS5102: Option removed.\nFound 1 error.\n'))
      output.end()
      expect(printed).toEqual(['tsconfig.json(3,5): error TS5102: Option removed.\n', 'Found 1 error.\n'])
      // a compiler that watches: the advice for each check, before the line that ends it
      const watched: string[] = []
      const watching = typeCheckerOutput({ tsconfig, config, workingDirectory: scene }, (text) => watched.push(text))
      const check = `${path.relative(scene, config)}(4,5): error TS5108: Removed.\n12:00:00 - Found 1 error. Watching for file changes.\n`
      watching.write(Buffer.from(check + check))
      const [reported, found] = [
        'tsconfig.json: error TS5108: Removed.\n',
        '12:00:00 - Found 1 error. Watching for file changes.\n'
      ]
      expect(watched).toEqual([reported, advice, found, reported, advice, found])
    })
  })

  describe('what the build says for a failure it cannot correct', () => {
    it('names the entry of @dcl/sdk that the installed package does not have, once', () => {
      write('node_modules/@dcl/sdk/package.json', { name: '@dcl/sdk', version: '7.35.2' })
      const text = (entry: string) =>
        `Could not resolve "${scene}/node_modules/@dcl/sdk/${entry}" (originally "@dcl/sdk/${entry}")`
      const error = { errors: [{ text: text('server') }, { text: text('server') }, { text: text('a/b') }, {}] }
      const missing = (entry: string) =>
        i18next.t('errors.bundle.sdk_entry_missing', { entry, version: '7.35.2' }).replace(/\s+/g, ' ')
      expect(rebuildFailure(error, scene)).toBe(`${missing('server')}\n${missing('a/b')}`)
      expect(missing('server')).toContain('The installed @dcl/sdk 7.35.2 has no "server" entry (@dcl/sdk/server)')
      rmSync(path.join(scene, 'node_modules'), { recursive: true })
      const resolve = jest.spyOn(require, 'resolve').mockImplementation(() => {
        throw new Error('not installed')
      })
      expect(rebuildFailure({ errors: [{ text: 'Could not resolve "@dcl/sdk/server"' }] }, scene)).toContain(
        'The installed @dcl/sdk has no "server" entry'
      )
      resolve.mockRestore()
    })

    it('says the error of any other build that fails', () => {
      const error = Object.assign(new Error('Build failed with 1 error'), {
        errors: [{ text: 'Could not resolve "./missing"' }]
      })
      expect(rebuildFailure(error, scene)).toBe('Could not rebuild bundle: Error: Build failed with 1 error')
      expect(rebuildFailure(undefined, scene)).toBe('Could not rebuild bundle: undefined')
    })
  })

  it('has every message in English, Spanish and Chinese, with the same values', () => {
    const locales = path.resolve(__dirname, '../../../packages/@dcl/sdk-commands/src/locales')
    const flat = (messages: object, prefix = ''): [string, string][] =>
      Object.entries(messages).flatMap(([key, value]) =>
        typeof value === 'string' ? [[`${prefix}${key}`, value]] : flat(value, `${prefix}${key}.`)
      )
    const messages = (language: string): Record<string, string> => {
      const json = JSON.parse(readFileSync(path.join(locales, `${language}.json`), 'utf-8'))
      return Object.fromEntries(flat(json))
    }
    const values = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map(([, name]) => name).sort()
    const english = messages('en')
    expect(Object.keys(english)).toEqual(expect.arrayContaining(['tsconfig.updated', 'tsconfig.summary.set']))
    for (const language of ['es', 'zh']) {
      const translated = messages(language)
      for (const key of Object.keys(english)) {
        expect([key, values(translated[key] ?? '')]).toEqual([key, values(english[key])])
      }
      expect(Object.keys(translated).sort()).toEqual(Object.keys(english).sort())
    }
  })
})
