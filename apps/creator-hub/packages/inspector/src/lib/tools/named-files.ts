import type { ToolDataLayer } from './context';

const TEXT_FILE = /\.(tsx?|jsx?|mjs|cjs|json|composite)$/i;
/** Built code repeats the composite as it was, and a dot folder is an editor's own. */
const SKIPPED = /^(bin\/|\.)/;
const CODE = /^(?!assets\/|custom\/).*\.(tsx?|jsx?|mjs|cjs)$/i;

/**
 * Which of `paths` the scene's code, composites and JSON mention by file name. Null when that
 * can't be told, because a file could not be read or the listing has none of the scene's code.
 */
export async function filesNamedByScene(
  dataLayer: Pick<ToolDataLayer, 'getFile' | 'getFilesSizes'>,
  paths: string[],
): Promise<Set<string> | null> {
  try {
    const { files } = await dataLayer.getFilesSizes({ path: '', ignore: [] });
    const texts = files.map(f => f.path).filter(p => TEXT_FILE.test(p) && !SKIPPED.test(p));
    if (!texts.some(path => CODE.test(path))) return null;
    const named = new Set<string>();
    for (const path of texts) {
      const text = new TextDecoder().decode((await dataLayer.getFile({ path })).content);
      for (const p of paths) if (text.includes(p.slice(p.lastIndexOf('/') + 1))) named.add(p);
    }
    return named;
  } catch {
    return null;
  }
}
