import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runBin } from './bin.helpers.js'

// Tests type-check their fixtures with the `tsc` command of the installed TypeScript. TypeScript 7 is the native
// compiler: its in-process API (`typescript/unstable/*`) is not stable, so the tests read what the command prints.
type TscDiagnostic = { file?: string; line: number; code: number; message: string }

// A project file: tsconfig.json, jsconfig.json, or one named after them (tsconfig.app.json).
const CONFIG_FILE = /^[jt]sconfig(?:\..+)?\.json$/

/**
 * Runs `tsc` in a folder and returns the diagnostics it prints, in its order. `file` is relative to the folder;
 * `line` is zero-based; the lines of a chained message are joined with a line break. Throws on a diagnostic that
 * names no file (a missing global type, an option of the command line) or that names a tsconfig.json or
 * jsconfig.json (an option the file states): the command then skips the checks of the files, so their diagnostics
 * would be absent, not empty. Throws as well when the command fails and prints no diagnostic.
 */
function tsc(cwd: string, args: string[]): TscDiagnostic[] {
  const { stdout, stderr, status } = runBin(
    'typescript',
    'tsc',
    ['--pretty', 'false', ...args],
    cwd
  )
  const diagnostics: TscDiagnostic[] = []
  for (const line of stdout.split('\n')) {
    const match = /^(?:(.+)\((\d+),\d+\): )?error TS(\d+): (.*)$/.exec(line)
    if (match)
      diagnostics.push({
        file: match[1],
        line: Number(match[2] ?? 1) - 1,
        code: Number(match[3]),
        message: match[4]!
      })
    else if (/^\s+\S/.test(line) && diagnostics.length)
      diagnostics.at(-1)!.message += `\n${line.trim()}`
  }
  const global = diagnostics.find(
    ({ file }) => file === undefined || CONFIG_FILE.test(path.basename(file))
  )
  if (global)
    throw new Error(
      `tsc checked no file: ${global.file ? `${global.file}: ` : ''}error TS${global.code}: ${global.message}\n${stderr}`
    )
  if (status !== 0 && !diagnostics.length) throw new Error(`tsc failed: ${stderr || stdout}`)
  return diagnostics
}

/** The configuration `tsc --showConfig` resolves for a project file: its options and the files it names. */
function tscConfig(project: string): {
  compilerOptions: Record<string, unknown>
  files: string[]
} {
  const { stdout, stderr, status } = runBin(
    'typescript',
    'tsc',
    ['-p', project, '--showConfig'],
    path.dirname(project)
  )
  if (status !== 0) throw new Error(`tsc --showConfig failed: ${stderr || stdout}`)
  return JSON.parse(stdout)
}

// Without the standard library `tsc` reports the global types it misses and checks nothing else, so the lone file
// gets them empty.
const GLOBALS = ['Array<T>', 'Boolean', 'CallableFunction', 'Function', 'IArguments']
  .concat(['NewableFunction', 'Number', 'Object', 'RegExp', 'String'])
  .map((name) => `interface ${name} {}\n`)
  .join('')

// A last line that never type-checks. Its diagnostic proves that the checker reached the end of the file.
const CANARY = 'const tsc_checked_this_file: 0 = 1\n'

/**
 * Type-checks one source text alone, strict and without the standard library; returns its own diagnostics. Throws
 * when the checker did not report the canary line: a file it skipped (`// @ts-nocheck`) has no diagnostics, which
 * must not read as a clean file. A file with syntax errors is not checked further; its syntax diagnostics are
 * returned.
 */
function checkAlone(file: string, text: string): TscDiagnostic[] {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'tsc-fixture-'))
  try {
    const body = text.endsWith('\n') || !text ? text : `${text}\n`
    const canary = body.split('\n').length - 1
    writeFileSync(path.join(directory, 'globals.d.ts'), GLOBALS)
    writeFileSync(path.join(directory, file), body + CANARY)
    const own = tsc(directory, ['--noLib', '--strict', '--noEmit', 'globals.d.ts', file]).filter(
      (diagnostic) => diagnostic.file === file
    )
    const rest = own.filter(
      (diagnostic) => !(diagnostic.line === canary && diagnostic.code === 2322)
    )
    if (rest.length === own.length && !own.some((diagnostic) => diagnostic.code < 2000))
      throw new Error(`tsc did not type-check ${file}`)
    return rest
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export { checkAlone, tsc, tscConfig }
export type { TscDiagnostic }
