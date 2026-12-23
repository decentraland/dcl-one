import type { CliComponents } from '../components'

const COMPOSITE_FILE_MAX_BYTES = 16 * 1024 * 1024 // 16 MB — sanity cap on hand-authored composites; rejects DoS-shaped inputs without bothering legitimate ones.
/**
 * The editor's save writes a composite in place, and the watcher rebuilds as soon as the file
 * changes, so a read can catch it half-written. Such a read fails to parse; wait this long and
 * read it once more before reporting the composite as broken.
 */
const PARTIAL_READ_RETRY_MS = 100

/** Reads the JSON of a composite; `file` names it in the errors. */
export async function readCompositeJson(
  components: Pick<CliComponents, 'fs'>,
  filePath: string,
  file: string
): Promise<any> {
  const read = async () => {
    const fileBuffer = await components.fs.readFile(filePath)
    if (fileBuffer.length > COMPOSITE_FILE_MAX_BYTES) {
      throw new Error(
        `Composite file '${file}' is ${fileBuffer.length} bytes (cap ${COMPOSITE_FILE_MAX_BYTES}); refusing to parse.`
      )
    }
    return JSON.parse(new TextDecoder().decode(fileBuffer))
  }
  try {
    return await read()
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    await new Promise((resolve) => setTimeout(resolve, PARTIAL_READ_RETRY_MS))
    return read()
  }
}
