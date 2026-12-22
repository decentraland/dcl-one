// Keeps the level editor's unused block files out of a deploy. The editor saves every edit of a
// block as a new model under `assets/level` and leaves the old one for undo, so a session of edits
// holds many files no entity shows. They are deleted when the scene is next opened: by the editor,
// or here under Bevy, whose scene host counts loading the scene as a step to undo.
import fs from 'fs';
import path from 'path';
import log from 'electron-log/main';

const LEVEL_DIR = 'assets/level';
const LEVEL_FILE = /-[0-9a-f]{16}\.(glb|png|jpg)$/;
const TEXT_FILE = /\.(tsx?|jsx?|mjs|cjs|json|composite)$/i;
const SECTION_START = '# Creator Hub: unused level editor files, listed only while it deploys';
const SECTION_END = '# End of unused level editor files';

/** Every file of the scene but its packages, its built code and the dot folders. */
function sceneFiles(dir: string, folder = ''): string[] {
  return fs.readdirSync(path.join(dir, folder), { withFileTypes: true }).flatMap(entry => {
    const file = folder ? `${folder}/${entry.name}` : entry.name;
    if (!entry.isDirectory()) return [file];
    if (entry.name === 'node_modules' || entry.name.startsWith('.') || file === 'bin') return [];
    return sceneFiles(dir, file);
  });
}

/**
 * Block models and textures that no composite, code or JSON of the scene names. Their names carry
 * a hash of their content, so a mention of the name anywhere counts. A texture stays while a model
 * that stays names it.
 */
export function unusedLevelFiles(dir: string): string[] {
  if (!fs.existsSync(path.join(dir, LEVEL_DIR))) return [];
  const files = sceneFiles(dir);
  const written = files.filter(file => file.startsWith(`${LEVEL_DIR}/`) && LEVEL_FILE.test(file));
  if (written.length === 0) return [];
  const used = new Set<string>();
  const keepNamedBy = (file: string) => {
    const content = fs.readFileSync(path.join(dir, file));
    for (const other of written) {
      if (!used.has(other) && content.includes(path.posix.basename(other))) used.add(other);
    }
  };
  files.filter(file => TEXT_FILE.test(file)).forEach(keepNamedBy);
  [...used].filter(file => file.endsWith('.glb')).forEach(keepNamedBy);
  return written.filter(file => !used.has(file));
}

/** How old a file has to be to delete it: the scene that names a newer one may still be saving. */
const SETTLED_MS = 60_000;

/** Delete the unused files. Only while no undo history can bring one back. */
export function deleteUnusedLevelFiles(dir: string): void {
  for (const file of unusedLevelFiles(dir)) {
    const full = path.join(dir, file);
    if (Date.now() - fs.statSync(full).mtimeMs > SETTLED_MS) fs.rmSync(full);
  }
}

/** Take the list of unused files out of the scene's `.dclignore`, as a crashed deploy left it. */
export function clearUnusedLevelFiles(dir: string): void {
  const dclignore = path.join(dir, '.dclignore');
  if (!fs.existsSync(dclignore)) return;
  const content = fs.readFileSync(dclignore, 'utf8');
  const start = content.indexOf(SECTION_START);
  if (start < 0) return;
  const end = content.indexOf(SECTION_END, start);
  const rest = end < 0 ? '' : content.slice(end + SECTION_END.length).replace(/^\r?\n/, '');
  fs.writeFileSync(dclignore, content.slice(0, start) + rest);
}

/** List the unused files in the scene's `.dclignore`, which has to exist, and return them. */
export function ignoreUnusedLevelFiles(dir: string): string[] {
  clearUnusedLevelFiles(dir);
  const unused = unusedLevelFiles(dir);
  if (unused.length === 0) return [];
  const dclignore = path.join(dir, '.dclignore');
  const content = fs.readFileSync(dclignore, 'utf8');
  const head = content === '' || content.endsWith('\n') ? content : `${content}\n`;
  fs.writeFileSync(dclignore, `${head}${[SECTION_START, ...unused, SECTION_END].join('\n')}\n`);
  return unused;
}

/** Changes whenever a file that can name a block file is saved, even with the same content. */
function textFilesStamp(dir: string): string {
  return sceneFiles(dir)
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
export async function withoutUnusedLevelFiles<T>(
  dir: string,
  collect: () => Promise<T>,
  discard: (collected: T) => Promise<unknown>,
): Promise<T> {
  let before = '';
  let left: string[] = [];
  try {
    before = textFilesStamp(dir);
    left = ignoreUnusedLevelFiles(dir);
  } catch (error) {
    log.warn('[LevelFiles] Could not leave out the unused files', { dir, error });
  }
  let collected: T;
  try {
    collected = await collect();
  } finally {
    restoreLevelFiles(dir);
  }
  if (left.length === 0 || !savedSince(dir, before)) return collected;
  log.info('[LevelFiles] The scene was saved while it was collected; collecting it again');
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

/** `clearUnusedLevelFiles` for callers that go on without it. */
export function restoreLevelFiles(dir: string): void {
  try {
    clearUnusedLevelFiles(dir);
  } catch (error) {
    log.warn('[LevelFiles] Could not restore .dclignore', { dir, error });
  }
}
