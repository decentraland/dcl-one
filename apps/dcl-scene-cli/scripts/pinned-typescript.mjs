// The TypeScript of typescript-release.lock for a script: the two tarballs build.rs embeds, from
// the same cache, verified against the same sha256, unpacked as the CLI installs them in a scene.
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const lockFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../typescript-release.lock')

/** Writes `typescript` and this platform's package below `<dir>/node_modules`; gives the `tsc.js` node runs. */
export async function installPinnedTypescript(dir) {
  const lock = Object.fromEntries(readFileSync(lockFile, 'utf8').split('\n')
    .filter(line => line.includes('=') && !line.startsWith('#'))
    .map(line => [line.slice(0, line.indexOf('=')).trim(), line.slice(line.indexOf('=') + 1).trim()]))
  const { CARGO_HOME, TYPESCRIPT_EMBED_CACHE } = process.env
  const cache = path.join(
    TYPESCRIPT_EMBED_CACHE || path.join(CARGO_HOME || path.join(homedir(), '.cache'), 'dcl-scene-cli-typescript'),
    lock.version)
  for (const name of ['typescript', `@typescript/typescript-${process.platform}-${process.arch}`]) {
    if (!lock[name]) throw new Error(`typescript-release.lock pins no ${name}`)
    const file = name.split('/').pop()
    const tarball = path.join(cache, `${file}-${lock.version}.tgz`)
    const pinned = bytes => createHash('sha256').update(bytes).digest('hex') === lock[name]
    if (!existsSync(tarball) || !pinned(readFileSync(tarball))) {
      const url = lock.url.replace('{package}', name).replace('{file}', file).replace('{version}', lock.version)
      const response = await fetch(url)
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`${url}: HTTP ${response.status}`)
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      if (!pinned(bytes)) throw new Error(`${url} is not the file typescript-release.lock pins`)
      mkdirSync(cache, { recursive: true })
      const part = `${tarball}.${process.pid}.${randomBytes(8).toString('hex')}`
      writeFileSync(part, bytes, { flag: 'wx' })
      try {
        renameSync(part, tarball)
      } catch (err) {
        rmSync(part, { force: true })
        if (!existsSync(tarball) || !pinned(readFileSync(tarball))) throw err
      }
    }
    const target = path.join(dir, 'node_modules', name)
    mkdirSync(target, { recursive: true })
    execFileSync('tar', ['-xzf', tarball, '-C', target, '--strip-components=1'])
  }
  return path.join(dir, 'node_modules/typescript/lib/tsc.js')
}
