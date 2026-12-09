import type { FileSystemInterface } from '@dcl/inspector'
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
 * Writes `content` to a temporary file beside `filePath`, then renames it over `filePath`, so a
 * reader sees either the old file or the new one, never a half-written one. The build watcher
 * rebuilds as soon as a scene file changes and would otherwise read the composite mid-write.
 * The temporary name starts with a dot and ends in `.tmp`, so `.dclignore`, the preview's file
 * notifier and the bundle watcher all skip it.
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
    // Inside the try, so a write that fails partway (disk full, I/O error) leaves no temporary file.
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
    // The target stayed locked: write it in place rather than lose the save.
    await fs.writeFile(filePath, content)
  } finally {
    // Another program (an antivirus scanner on Windows) can hold the new file open for a moment.
    await fs
      .rm(tempPath, { force: true })
      .catch((err: any) =>
        printWarning(logger, `Could not remove the temporary file ${tempPath}: ${err?.message ?? err}`)
      )
  }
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
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectWorkingDirectory, filePath)
      return fs.fileExists(resolvedPath)
    },
    async readFile(filePath: string): Promise<Buffer> {
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectWorkingDirectory, filePath)
      return fs.readFile(resolvedPath)
    },
    async writeFile(filePath: string, content: Buffer): Promise<void> {
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectWorkingDirectory, filePath)
      const folder = path.dirname(resolvedPath)
      if (!(await fs.directoryExists(folder))) {
        await fs.mkdir(folder, { recursive: true })
      }
      await writeFileAtomically({ fs, logger }, resolvedPath, content as Uint8Array)
    },
    async rm(filePath: string) {
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectWorkingDirectory, filePath)
      await fs.rm(resolvedPath)
    },
    async rmdir(dirPath: string) {
      const resolvedPath = path.isAbsolute(dirPath) ? dirPath : path.resolve(projectWorkingDirectory, dirPath)
      await fs.rm(resolvedPath, { recursive: true })
    },
    async readdir(dirPath: string): Promise<{ name: string; isDirectory: boolean }[]> {
      if (dirPath.indexOf('/../') !== -1) {
        throw new Error('The usage of /../ is not allowed')
      }

      const root = dirPath === '.' || dirPath === './' || dirPath === ''
      const resolvedPath = root ? projectWorkingDirectory : dirPath

      const result = await fs.readdir(resolvedPath)
      return Promise.all(
        result.map(async (name) => ({
          name: pathToPosix(name),
          isDirectory: await fs.directoryExists(path.resolve(dirPath, name))
        }))
      )
    },
    cwd(): string {
      return pathToPosix(projectWorkingDirectory)
    },
    async stat(filePath: string): Promise<{ size: number }> {
      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(projectWorkingDirectory, filePath)
      const stats = await fs.stat(resolvedPath)
      return { size: Number(stats.size) }
    }
  }
}
