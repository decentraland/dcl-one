import * as fs from 'fs'
import * as path from 'path'

// Every reader here lists a folder's names sorted by code unit: what is generated from a list has one order on
// every file system.
export function getSnippetsfile(dir: string) {
  const fileNames = fs.readdirSync(dir).sort()
  const filePaths = fileNames.map((fileName) => path.resolve(dir, fileName))
  const stats = filePaths.map((filePath) => fs.statSync(filePath))

  // Return value
  const files: string[] = []
  for (const [index, stat] of stats.entries()) {
    const fileName = fileNames[index]
    if (stat.isDirectory() && fileName !== 'dist') {
      files.push(fileName)
    }
  }
  return files
}

export function getFilePathsSync(dir: string, recursive: boolean = true): string[] {
  // variables
  const fileNames = fs.readdirSync(dir).sort()
  const filePaths = fileNames.map((fileName) => path.resolve(dir, fileName))
  const stats = filePaths.map((filePath) => fs.statSync(filePath))

  // Return value
  const files: string[] = []

  for (const [index, stat] of stats.entries()) {
    if (stat.isDirectory()) {
      if (recursive) {
        const folderFiles = getFilePathsSync(filePaths[index]).map((fileName) =>
          path.posix.join(fileNames[index], fileName)
        )
        files.push(...folderFiles)
      }
    } else {
      files.push(fileNames[index])
    }
  }

  return files
}

export type PathItem = { path: string; isDirectory: boolean }

export function getPathsSync(dir: string, recursive: boolean = true): PathItem[] {
  // variables
  const fileNames = fs.readdirSync(dir).sort()
  const filePaths = fileNames.map((fileName) => path.resolve(dir, fileName))
  const stats = filePaths.map((filePath) => fs.statSync(filePath))

  // Return value
  const files: { path: string; isDirectory: boolean }[] = []

  for (const [index, stat] of stats.entries()) {
    files.push({ path: fileNames[index], isDirectory: stat.isDirectory() })

    if (stat.isDirectory() && recursive) {
      const folderFiles = getPathsSync(filePaths[index]).map((fileName) => ({
        path: path.posix.join(fileNames[index], fileName.path),
        isDirectory: fileName.isDirectory
      }))
      files.push(...folderFiles)
    }
  }

  return files
}
