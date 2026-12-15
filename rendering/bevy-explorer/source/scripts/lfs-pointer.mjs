export const lfsPointerHeader = Buffer.from('version https://git-lfs.github.com/spec/v1')

export function isLfsPointer(bytes) {
  return bytes.subarray(0, lfsPointerHeader.length).equals(lfsPointerHeader)
}
