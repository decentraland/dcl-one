import type { FileSystemInterface } from '@dcl/inspector'
import { lstat, realpath } from 'fs/promises'
import path from 'path'
import type { CliComponents } from '../../../components'
import { printWarning } from '../../../logic/beautiful-logs'

/**
 * Convert paths to posix stlye
 * .i.e: scene\\assets\\main.composite -> scene/assets/main.composite
 */
export function pathToPosix(value: string): string {
  return value.replace(/\\/g, '/')
}

/** Errors Windows gives a rename while another program briefly holds the target file open. */
const RENAME_BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_ATTEMPTS = 5
const RENAME_RETRY_MS = 20
let tempFileCounter = 0

/**
 * Writes `content` to a temporary file `.<name>.<pid>.<n>.tmp` beside `filePath`, then renames it
 * over `filePath`, so a reader sees either the old file or the new one, never a half-written one.
 * A rename refused with `EPERM`, `EACCES` or `EBUSY` is retried; if it keeps being refused, the
 * file is written in place and a warning says so. The temporary file is always removed.
 */
export async function writeFileAtomically(
  { fs, logger }: Pick<CliComponents, 'fs' | 'logger'>,
  filePath: string,
  content: Uint8Array
): Promise<void> {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${tempFileCounter++}.tmp`
  )
  try {
    await fs.writeFile(tempPath, content)
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(tempPath, filePath)
        return
      } catch (err: any) {
        if (!RENAME_BUSY_CODES.has(err?.code)) throw err
        if (attempt === RENAME_ATTEMPTS) break
        await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS * attempt))
      }
    }
    printWarning(logger, `Could not replace ${filePath} in one step, so it was written in place, not atomically.`)
    await fs.writeFile(filePath, content)
  } finally {
    await fs
      .rm(tempPath, { force: true })
      .catch((err: any) =>
        printWarning(logger, `Could not remove the temporary file ${tempPath}: ${err?.message ?? err}`)
      )
  }
}

/** Tells if `target` is `root` or a path below it. Both are absolute. */
function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * Tells if two absolute paths name the same place, as `isInside` compares them: on Windows
 * whatever the letter case.
 */
export function isSame(one: string, other: string, relative = path.relative): boolean {
  return relative(one, other) === ''
}

/** The real path of `target`, with the links of the part of it that exists resolved. */
async function realpathOfExisting(target: string): Promise<string> {
  const missing: string[] = []
  for (let current = target; ;) {
    try {
      return path.join(await realpath(current), ...missing)
    } catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err
      // a link to a file that does not exist: where a write would land is not known
      if (await lstat(current).catch(() => undefined)) throw err
      const parent = path.dirname(current)
      if (parent === current) throw err
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

/**
 * Resolves `filePath` against the project folder. The data layer serves the files of one
 * project, so a path that leaves that folder is an error: an absolute path elsewhere, one
 * with `..`, or one that goes through a link to a place outside. With `keepLast` the last
 * part of the path is not followed when it is a link: removing a link removes only the link.
 */
export async function resolveInProject(
  projectWorkingDirectory: string,
  filePath: string,
  options: { keepLast?: boolean } = {}
): Promise<string> {
  const root = path.resolve(projectWorkingDirectory)
  const resolved = path.resolve(root, filePath)
  const outside = () => new Error(`The path ${filePath} is outside the project folder`)
  if (!isInside(root, resolved)) throw outside()
  if (options.keepLast && isSame(root, resolved)) throw outside()

  const realRoot = await realpathOfExisting(root)
  const real = options.keepLast
    ? path.join(await realpathOfExisting(path.dirname(resolved)), path.basename(resolved))
    : await realpathOfExisting(resolved)
  if (!isInside(realRoot, real)) throw outside()
  // the project folder reached by another name, such as a link inside it that points up
  if (options.keepLast && isSame(realRoot, real)) throw outside()
  return resolved
}

export function createFileSystemInterfaceFromFsComponent(
  { fs, logger }: Pick<CliComponents, 'fs' | 'logger'>,
  projectWorkingDirectory: string = process.cwd()
): FileSystemInterface {
  return {
    dirname(value: string): string {
      return pathToPosix(path.dirname(value))
    },
    basename(value: string): string {
      return pathToPosix(path.basename(value))
    },
    join(...paths: string[]): string {
      return path.join(...paths)
    },
    async existFile(filePath: string): Promise<boolean> {
      // a path outside the project folder is not one of its files
      const resolvedPath = await resolveInProject(projectWorkingDirectory, filePath).catch(() => undefined)
      return resolvedPath !== undefined && fs.fileExists(resolvedPath)
    },
    async readFile(filePath: string): Promise<Buffer> {
      const resolvedPath = await resolveInProject(projectWorkingDirectory, filePath)
      return fs.readFile(resolvedPath)
    },
    async writeFile(filePath: string, content: Buffer): Promise<void> {
      const resolvedPath = await resolveInProject(projectWorkingDirectory, filePath)
      const folder = path.dirname(resolvedPath)
      if (!(await fs.directoryExists(folder))) {
        await fs.mkdir(folder, { recursive: true })
      }
      await writeFileAtomically({ fs, logger }, resolvedPath, content as Uint8Array)
    },
    async rm(filePath: string) {
      const resolvedPath = await resolveInProject(projectWorkingDirectory, filePath, { keepLast: true })
      await fs.rm(resolvedPath)
    },
    async rmdir(dirPath: string) {
      const resolvedPath = await resolveInProject(projectWorkingDirectory, dirPath, { keepLast: true })
      await fs.rm(resolvedPath, { recursive: true })
    },
    async readdir(dirPath: string): Promise<{ name: string; isDirectory: boolean }[]> {
      if (dirPath.indexOf('/../') !== -1) {
        throw new Error('The usage of /../ is not allowed')
      }

      const resolvedPath = await resolveInProject(projectWorkingDirectory, dirPath)

      const result = await fs.readdir(resolvedPath)
      return Promise.all(
        result.map(async (name) => ({
          name: pathToPosix(name),
          isDirectory: await fs.directoryExists(path.resolve(resolvedPath, name))
        }))
      )
    },
    cwd(): string {
      return pathToPosix(projectWorkingDirectory)
    },
    async stat(filePath: string): Promise<{ size: number }> {
      const resolvedPath = await resolveInProject(projectWorkingDirectory, filePath)
      const stats = await fs.stat(resolvedPath)
      return { size: Number(stats.size) }
    }
  }
}
