// Trusted whole-image scan: the preparation job emits bounded, overlapping
// chunks of every archive byte and each decoded gzip payload. No image runs.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const { enumerateArtifact, isLfsPointer, loadAllowlist, scanBuffer } = await import(pathToFileURL(process.argv[5]).href)

const limits = { files: 20000, totalBytes: 33 * 1024 ** 3, fileBytes: 4 * 1024 ** 2 + 4096, depth: 1 }

export function scanPreview(root, directory, revision, key) {
  if (!key || key.length < 8 || key.length > 256) throw new Error('missing or invalid scan key')
  // Packaging discards source paths. Only public file IDs approved by the
  // trusted commit may occur anywhere in image chunks; keys are never allowed.
  const allowed = new Set([...loadAllowlist(root, revision).values()].flatMap(ids => [...ids]))
  const encoded = [Buffer.from(key).toString('base64'),
    [...Buffer.from(key)].map(b => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join(''),
    [...key].map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('')]
  const files = enumerateArtifact(directory, limits)
  if (!files.files.length) throw new Error('empty scan input')
  let failed = files.problems.length > 0
  for (const { full } of files.files) {
    const bytes = readFileSync(full)
    if (isLfsPointer(bytes) || scanBuffer(bytes, key, allowed).length
      || encoded.some(pattern => bytes.includes(Buffer.from(pattern)))) failed = true
  }
  // Never print image bytes, matching text, paths from an archive or the key.
  console.log('check key: ran')
  console.log('check url: ran')
  const passed = !failed
  console.log(passed ? 'Whole-image scan: PASS' : 'Whole-image scan: FAIL')
  return passed
}

try {
  if (!scanPreview(process.argv[2], process.argv[3], process.argv[4], process.env.FIGMA_FILE_KEY)) process.exitCode = 1
} catch {
  console.error('Whole-image scan failed; no image bytes were cleared')
  process.exitCode = 1
}
