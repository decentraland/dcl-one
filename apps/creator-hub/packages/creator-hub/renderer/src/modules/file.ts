export function toMB(bytes: number): number {
  return bytes / 1024 / 1024;
}

const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;

export function formatSize(size: number): string {
  if (size < KB) {
    return `${size.toFixed(2)} B`;
  }
  if (size < MB) {
    return `${(size / KB).toFixed(2)} KB`;
  }
  if (size < GB) {
    return `${(size / MB).toFixed(2)} MB`;
  }
  return `${(size / GB).toFixed(2)} GB`;
}
