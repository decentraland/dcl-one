// Keeps the Blocks tool's unused files out of a deploy. The editor saves every edit of a
// block as a new model under `assets/blocks` and leaves the old one for undo, so a session of edits
// holds many files no entity shows. They are deleted when the scene is next opened.
import fs from 'fs';
import path from 'path';
import log from 'electron-log/main';

const BLOCKS_DIR = 'assets/blocks';
const MAIN_COMPOSITE = 'assets/scene/main.composite';
/** The edits of levels that were not saved, which the editor brings back. */
const DRAFTS_DIR = '.editor/levels';
const BLOCKS_FILE = /-[0-9a-f]{16}\.(glb|png|jpg)$/;
/** Whether a scene file is one the Blocks tool writes, named after its content. */
export const isBlocksFile = (file: string) =>
  file.startsWith(`${BLOCKS_DIR}/`) && BLOCKS_FILE.test(file);
const TEXT_FILE = /\.(tsx?|jsx?|mjs|cjs|json|composite)$/i;
const COMPOSITE_FILE = /(\.|(^|\/))composite(\.json)?$/i;
const SECTION_START = '# Creator Hub: unused Blocks files, listed only while it deploys';
const SECTION_END = '# End of unused Blocks files';

/**
 * `linked` files are the scene's by a link, so other scenes may use them too. `inLinkedFolder` ones
 * are inside a folder that is a link.
 */
export type SceneFile = { file: string; linked: boolean; inLinkedFolder: boolean };

/** Every file of the scene but its packages, its built code and the dot folders. */
export function sceneFiles(
  dir: string,
  folder = '',
  inLinkedFolder = false,
  above: string[] = [],
): SceneFile[] {
  const inside = [...above, fs.realpathSync(path.join(dir, folder))];
  return fs.readdirSync(path.join(dir, folder), { withFileTypes: true }).flatMap(entry => {
    const file = folder ? `${folder}/${entry.name}` : entry.name;
    const full = path.join(dir, file);
    const isLink = entry.isSymbolicLink();
    const target = isLink ? fs.statSync(full, { throwIfNoEntry: false }) : entry;
    if (!target) return [];
    if (!target.isDirectory()) return [{ file, linked: inLinkedFolder || isLink, inLinkedFolder }];
    if (entry.name === 'node_modules' || entry.name.startsWith('.') || file === 'bin') return [];
    // A link back to a folder this one is in would never end.
    if (isLink && inside.includes(fs.realpathSync(full))) return [];
    return sceneFiles(dir, file, inLinkedFolder || isLink, inside);
  });
}

function isJson(file: string): boolean {
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Block models and textures that no composite, code or JSON of the scene names. Their names carry
 * a hash of their content, so a mention of the name anywhere counts. A texture stays while a model
 * that stays names it. None while the main composite is missing or a composite is damaged: what the
 * scene uses is then not known. `alsoNamedBy`: other files whose mention counts.
 */
export function unusedBlocksFiles(dir: string, alsoNamedBy: string[] = []): string[] {
  if (!fs.existsSync(path.join(dir, BLOCKS_DIR))) return [];
  const files = sceneFiles(dir);
  const written = files
    .filter(({ file, linked }) => !linked && isBlocksFile(file))
    .map(({ file }) => file);
  if (written.length === 0) return [];
  const texts = files.map(({ file }) => file).filter(file => TEXT_FILE.test(file));
  if (!texts.includes(MAIN_COMPOSITE)) return [];
  const damaged = texts.find(file => COMPOSITE_FILE.test(file) && !isJson(path.join(dir, file)));
  if (damaged) {
    log.warn('[BlocksFiles] Kept every file: a composite can’t be read', { dir, damaged });
    return [];
  }
  const used = new Set<string>();
  const keepNamedBy = (file: string) => {
    const content = fs.readFileSync(path.join(dir, file));
    for (const other of written) {
      if (!used.has(other) && content.includes(path.posix.basename(other))) used.add(other);
    }
  };
  [...texts, ...alsoNamedBy].forEach(keepNamedBy);
  [...used].filter(file => file.endsWith('.glb')).forEach(keepNamedBy);
  return written.filter(file => !used.has(file));
}

/** How old a file has to be to delete it: the scene that names a newer one may still be saving. */
const SETTLED_MS = 60_000;

function draftFiles(dir: string): string[] {
  const folder = path.join(dir, DRAFTS_DIR);
  if (!fs.existsSync(folder)) return [];
  return fs
    .readdirSync(folder)
    .flatMap(name => (TEXT_FILE.test(name) ? `${DRAFTS_DIR}/${name}` : []));
}

/**
 * Delete the unused files. Only while no undo history can bring one back. What an unsaved level
 * names stays, though a deploy leaves it out.
 */
export function deleteUnusedBlocksFiles(dir: string): void {
  for (const file of unusedBlocksFiles(dir, draftFiles(dir))) {
    const full = path.join(dir, file);
    if (Date.now() - fs.statSync(full).mtimeMs > SETTLED_MS) fs.rmSync(full);
  }
}

/** Take the list of unused files out of the scene's `.dclignore`, as a crashed deploy left it. */
export function clearUnusedBlocksFiles(dir: string): void {
  const dclignore = path.join(dir, '.dclignore');
  if (!fs.existsSync(dclignore)) return;
  const content = fs.readFileSync(dclignore, 'utf8');
  const start = content.indexOf(SECTION_START);
  if (start < 0) return;
  const end = content.indexOf(SECTION_END, start);
  const rest = end < 0 ? '' : content.slice(end + SECTION_END.length).replace(/^\r?\n/, '');
  const before = content.slice(0, start);
  // The line break the list was added after goes too, unless it now parts two of the creator's lines.
  const head = rest === '' || before.endsWith('\n\n') ? before.replace(/\n$/, '') : before;
  fs.writeFileSync(dclignore, head + rest);
}

/** List the unused files in the scene's `.dclignore`, which has to exist, and return them. */
export function ignoreUnusedBlocksFiles(dir: string): string[] {
  clearUnusedBlocksFiles(dir);
  const unused = unusedBlocksFiles(dir);
  if (unused.length === 0) return [];
  const dclignore = path.join(dir, '.dclignore');
  const content = fs.readFileSync(dclignore, 'utf8');
  const head = content && `${content}\n`;
  fs.writeFileSync(dclignore, `${head}${[SECTION_START, ...unused, SECTION_END].join('\n')}\n`);
  return unused;
}

/** Changes whenever a file that can name a block file is saved, even with the same content. */
function textFilesStamp(dir: string): string {
  return sceneFiles(dir)
    .map(({ file }) => file)
    .filter(file => TEXT_FILE.test(file))
    .map(file => {
      const { mtimeMs, size } = fs.statSync(path.join(dir, file));
      return `${file}:${mtimeMs}:${size}`;
    })
    .sort()
    .join('\n');
}

/**
 * Run a deploy's file collection with the unused files left out. The editor can still save while
 * the scene builds, and an undo or a redrawn shape can bring a left-out file back into the scene.
 * So when a file that can name one was saved meanwhile, the collection is dropped with `discard`
 * and done again with nothing left out. Not being able to tell what is unused leaves nothing out.
 */
export async function withoutUnusedBlocksFiles<T>(
  dir: string,
  collect: () => Promise<T>,
  discard: (collected: T) => Promise<unknown>,
): Promise<T> {
  let before = '';
  let left: string[] = [];
  try {
    before = textFilesStamp(dir);
    left = ignoreUnusedBlocksFiles(dir);
  } catch (error) {
    log.warn('[BlocksFiles] Could not leave out the unused files', { dir, error });
  }
  let collected: T;
  try {
    collected = await collect();
  } finally {
    restoreBlocksFiles(dir);
  }
  if (left.length === 0 || !savedSince(dir, before)) return collected;
  log.info('[BlocksFiles] The scene was saved while it was collected; collecting it again');
  await discard(collected);
  return collect();
}

function savedSince(dir: string, stamp: string): boolean {
  try {
    return textFilesStamp(dir) !== stamp;
  } catch {
    return true;
  }
}

/** `clearUnusedBlocksFiles` for callers that go on without it. */
export function restoreBlocksFiles(dir: string): void {
  try {
    clearUnusedBlocksFiles(dir);
  } catch (error) {
    log.warn('[BlocksFiles] Could not restore .dclignore', { dir, error });
  }
}
