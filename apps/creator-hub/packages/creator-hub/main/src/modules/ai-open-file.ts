// Opens a file the assistant linked in a reply, or one the creator picked in the Local Assets
// panel. A link is text a model wrote and the panel's path comes from the inspector iframe, so
// the only thing either can name is a file inside the scene open in the editor: a page goes to
// the browser, anything else to the creator's code editor, which shows a file and never runs it.
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { shell } from 'electron';

import * as code from './code';
import { getOpenProjectDir } from './mcp-discovery';
import { isInside } from './static-server';

const BROWSER_EXTENSIONS = new Set(['.html', '.htm']);

function linkToPath(link: string): string {
  if (/^file:/i.test(link)) return fileURLToPath(link);
  const target = link.split(/[?#]/)[0];
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

export async function openProjectFile(link: string): Promise<void> {
  const projectDir = getOpenProjectDir();
  if (projectDir === null) throw new Error('No scene is open');
  // Resolve symlinks on both sides, so a link inside the scene can't lead out of it.
  const [root, file] = await Promise.all([
    fs.realpath(projectDir),
    fs.realpath(path.resolve(projectDir, linkToPath(link))),
  ]);
  if (!isInside(root, file) || !(await fs.stat(file)).isFile()) {
    throw new Error('Refused to open a path that is not a file of the open scene');
  }
  if (BROWSER_EXTENSIONS.has(path.extname(file).toLowerCase())) {
    await shell.openExternal(pathToFileURL(file).href);
    return;
  }
  await code.open(file);
}
