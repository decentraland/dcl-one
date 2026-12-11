import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const library = createRequire(path.resolve(import.meta.dirname, '../package.json'))

/**
 * Runs with Node the command `bin` that the package `name` of the library declares, and returns what it printed and
 * its exit status. Throws, with what the command wrote to stderr, when it did not run to an exit status.
 */
function runBin(name: string, bin: string, args: string[], cwd?: string) {
  const manifest = library.resolve(`${name}/package.json`)
  const { bin: commands } = JSON.parse(readFileSync(manifest, 'utf8')) as {
    bin: Record<string, string>
  }
  const result = spawnSync(
    process.execPath,
    [path.resolve(path.dirname(manifest), commands[bin]!), ...args],
    { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }
  )
  if (result.error || result.status === null)
    throw new Error(
      `${bin} did not run: ${result.error?.message ?? `signal ${result.signal}`}\n${result.stderr ?? ''}`
    )
  return result
}

export { runBin }
