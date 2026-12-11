import { spawnSync } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { isAbsolute, join, relative, resolve } from 'path'

const SDK = resolve(__dirname, '../..')
const TARGET = 'scripts/rpc-api-generation/src/proto/engine_api.gen.ts'

// The stand-in protoc is a shell script: Windows starts no such file.
const onPosix = process.platform === 'win32' ? describe.skip : describe

onPosix('the protoc SDK_PROTOC names', () => {
  let dir: string
  let protoc: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sdk protoc '))
    protoc = join(dir, 'protoc')
    // In place of generating, it writes down the path it was started by and its arguments.
    writeFileSync(protoc, '#!/bin/sh\nprintf \'%s\\n\' "$0" "$@" > "$(dirname "$0")/started"\n')
    chmodSync(protoc, 0o755)
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /** What make's rule for one API module's types starts when SDK_PROTOC is `named`: [the program, ...its arguments]. */
  function started(named: string) {
    const env: NodeJS.ProcessEnv = { ...process.env, SDK_PROTOC: named }
    for (const name of ['MAKEFLAGS', 'MFLAGS', 'MAKELEVEL']) delete env[name]
    const run = spawnSync('make', ['--always-make', TARGET], { cwd: SDK, env, encoding: 'utf8' })
    expect(run.stderr).toBe('')
    expect(run.status).toBe(0)
    return readFileSync(join(dir, 'started'), 'utf8').trimEnd().split('\n')
  }

  it('is started from a folder with a space in its name', () => {
    const [program, ...args] = started(protoc)
    expect(program).toBe(protoc)
    expect(args[args.length - 1]).toMatch(/\/decentraland\/kernel\/apis\/engine_api\.proto$/)
  })

  it('is started by its absolute path when SDK_PROTOC is a relative one', () => {
    const [program] = started(relative(SDK, protoc))
    expect(isAbsolute(program)).toBe(true)
    expect(realpathSync(program)).toBe(realpathSync(protoc))
  })
})
