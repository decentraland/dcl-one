import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type * as Chokidar from 'chokidar';
import { watch } from 'chokidar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROJECT_ASSETS_CHANGED_EVENT, PROJECT_SCENE_SAVED_EVENT } from '/shared/types/ipc';

import { ignoreUnusedBlocksFiles } from './blocks-files';
import {
  isListedChange,
  isSceneSaveFile,
  startProjectWatcher,
  stopProjectWatcher,
} from './project-watcher';
import { getWindow } from './window';

vi.mock('chokidar', async importOriginal => {
  const chokidar = await importOriginal<typeof Chokidar>();
  return { ...chokidar, watch: vi.fn(chokidar.watch) };
});
vi.mock('./window', () => ({ getWindow: vi.fn() }));
vi.mock('../mainWindow', () => ({ MAIN_WINDOW_ID: 'main' }));
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn() } }));

const ROOT = '/scenes/demo';
const under = (rel: string) => `${ROOT}/${rel}`;

describe('project-watcher isListedChange', () => {
  const added = (rel: string) => isListedChange(ROOT, under(rel), 'add');
  const edited = (rel: string) => isListedChange(ROOT, under(rel), 'change');

  it('accepts a file added or removed anywhere the panel lists', () => {
    for (const rel of [
      'assets/tree.glb',
      'assets/models/nested/tree.glb',
      'design/gdd.md',
      'promote/index.html',
      'prototypes/rock.glb',
      'src/index.ts',
      'package.json',
      'notes.txt',
      '.dclignore',
      'src/.gitignore',
    ]) {
      expect(added(rel)).toBe(true);
      expect(isListedChange(ROOT, under(rel), 'unlink')).toBe(true);
    }
  });

  it('ignores the files the panel hides', () => {
    for (const rel of [
      '.env',
      '.claude/skills/x/SKILL.md',
      'assets/.DS_Store',
      'design/.cache/gdd.md',
      'node_modules/pkg/model.glb',
      'bin/index.js',
    ]) {
      expect(added(rel)).toBe(false);
    }
  });

  it('accepts a folder named bin below the top level', () => {
    expect(added('assets/bin/rock.glb')).toBe(true);
  });

  it('accepts an edit to a file whose contents the inspector reads', () => {
    for (const rel of [
      'assets/tree.glb',
      'prototypes/rock.glb',
      'design/cover.png',
      'assets/sound.mp3',
      'assets/data.json',
      'assets/script.ts',
      '.dclignore',
    ]) {
      expect(edited(rel)).toBe(true);
    }
  });

  it('ignores an edit that does not change what the panel shows', () => {
    for (const rel of [
      'src/index.ts',
      'scene.json',
      'package.json',
      'design/gdd.md',
      'promote/index.html',
      '.gitignore',
      'assets/notes.txt',
    ]) {
      expect(edited(rel)).toBe(false);
    }
  });

  it('ignores the scene-graph autosave the editor writes itself', () => {
    // These are the feedback-loop guards: without them the inspector's own ~100ms
    // main.composite autosave (a `.composite`) would loop the refresh.
    for (const rel of [
      'assets/scene/main.composite',
      'assets/scene/main.crdt',
      'assets/scene/entity-names.ts',
    ]) {
      expect(added(rel)).toBe(false);
      expect(edited(rel)).toBe(false);
    }
  });

  it('ignores a path outside the project root', () => {
    expect(isListedChange(ROOT, '/elsewhere/assets/tree.glb', 'add')).toBe(false);
  });

  it('ignores the project root itself', () => {
    expect(isListedChange(ROOT, ROOT, 'add')).toBe(false);
  });
});

describe('project-watcher isSceneSaveFile', () => {
  it('accepts the composite the editor autosaves', () => {
    expect(isSceneSaveFile(ROOT, under('assets/scene/main.composite'))).toBe(true);
  });

  it('accepts scene.json', () => {
    expect(isSceneSaveFile(ROOT, under('scene.json'))).toBe(true);
  });

  it('ignores the other files of the project', () => {
    expect(isSceneSaveFile(ROOT, under('assets/scene/entity-names.ts'))).toBe(false);
    expect(isSceneSaveFile(ROOT, under('assets/models/tree.glb'))).toBe(false);
    expect(isSceneSaveFile(ROOT, under('src/index.ts'))).toBe(false);
  });
});

describe('startProjectWatcher', () => {
  let project: string;
  let send: ReturnType<typeof vi.fn>;

  async function watchedFolders(): Promise<string[]> {
    const watcher = vi.mocked(watch).mock.results[0].value;
    await new Promise(resolve => watcher.once('ready', resolve));
    return Object.keys(watcher.getWatched())
      .map(folder => path.relative(project, folder).replace(/\\/g, '/'))
      .sort();
  }

  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-watcher-')));
    for (const folder of [
      'assets/models',
      'assets/scene',
      'src',
      'node_modules/pkg/assets',
      '.git/objects',
      'bin',
    ]) {
      fs.mkdirSync(path.join(project, folder), { recursive: true });
    }
    fs.writeFileSync(path.join(project, 'node_modules/pkg/assets/model.glb'), 'model');
    send = vi.fn();
    vi.mocked(getWindow).mockReturnValue({
      isDestroyed: () => false,
      webContents: { send },
    } as unknown as ReturnType<typeof getWindow>);
  });

  afterEach(async () => {
    await stopProjectWatcher(project);
    fs.rmSync(project, { recursive: true, force: true });
    vi.mocked(watch).mockClear();
  });

  describe('when the project has a Blocks file that nothing shows', () => {
    const old = 'assets/blocks/block-00000000000000aa.glb';

    beforeEach(() => {
      fs.mkdirSync(path.join(project, 'assets/blocks'));
      fs.writeFileSync(path.join(project, 'assets/scene/main.composite'), '{}');
      fs.writeFileSync(path.join(project, 'src/index.ts'), '');
      fs.writeFileSync(path.join(project, old), 'model');
      fs.utimesSync(path.join(project, old), 0, 0);
    });

    it('should delete it as the editor opens', () => {
      startProjectWatcher(project);
      expect(fs.existsSync(path.join(project, old))).toBe(false);
    });

    it('should keep one that goes unused while the editor is open', () => {
      fs.writeFileSync(path.join(project, 'src/index.ts'), `'${old}'`);
      startProjectWatcher(project);
      fs.writeFileSync(path.join(project, 'src/index.ts'), '');
      startProjectWatcher(project);
      expect(fs.existsSync(path.join(project, old))).toBe(true);
    });
  });

  describe('when the project has folders that the watcher ignores', () => {
    it('should watch the other folders only', async () => {
      startProjectWatcher(project);

      const folders = await watchedFolders();

      expect(folders).toEqual(expect.arrayContaining(['', 'assets', 'assets/models', 'src']));
      expect(folders.filter(folder => /^(node_modules|\.git|bin)(\/|$)/.test(folder))).toEqual([]);
    });
  });

  // On macOS a write in the moment after `ready` can come before the system delivers events to the
  // watch, most often while the whole suite runs. The test writes the model again until the watch
  // reports it: each check is 500 ms apart, longer than the 300 ms the watch waits for a write to
  // settle. The waits add up to more than the default 5 s of a test.
  describe('when a model is added below assets after the start', { timeout: 15_000 }, () => {
    it('should tell the main window that the assets of the project changed', async () => {
      startProjectWatcher(project);
      await watchedFolders();

      const model = path.join(project, 'assets/models/tree.glb');
      await vi.waitFor(
        () => {
          if (send.mock.calls.length === 0) fs.writeFileSync(model, 'model');
          expect(send).toHaveBeenCalled();
        },
        { timeout: 10_000, interval: 500 },
      );
      expect(send).toHaveBeenCalledWith(PROJECT_ASSETS_CHANGED_EVENT, {
        path: project,
        files: ['assets/models/tree.glb'],
      });
    });
  });

  // Retried like the model above, for the same reason.
  describe('when the data layer writes the scene composite', { timeout: 15_000 }, () => {
    it('should tell the main window that the scene of the project was saved', async () => {
      startProjectWatcher(project);
      await watchedFolders();

      const composite = path.join(project, 'assets/scene/main.composite');
      await vi.waitFor(
        () => {
          if (send.mock.calls.length === 0) fs.writeFileSync(composite, '{}');
          expect(send).toHaveBeenCalled();
        },
        { timeout: 10_000, interval: 500 },
      );
      expect(send).toHaveBeenCalledWith(PROJECT_SCENE_SAVED_EVENT, { path: project });
      expect(send).not.toHaveBeenCalledWith(PROJECT_ASSETS_CHANGED_EVENT, { path: project });
    });
  });

  describe('when a deploy that crashed left its list of unused block files', () => {
    it('should take it out of .dclignore', () => {
      const dclignore = path.join(project, '.dclignore');
      const block = 'assets/blocks/block-0000000000000001.glb';
      fs.mkdirSync(path.join(project, 'assets/blocks'), { recursive: true });
      fs.writeFileSync(path.join(project, block), '');
      fs.writeFileSync(path.join(project, 'assets/scene/main.composite'), '{}');
      fs.writeFileSync(dclignore, '*.md\n');
      ignoreUnusedBlocksFiles(project);
      expect(fs.readFileSync(dclignore, 'utf8')).toContain(block);

      startProjectWatcher(project);

      expect(fs.readFileSync(dclignore, 'utf8')).toBe('*.md\n');
    });
  });

  describe('when the same project is started two times', () => {
    it('should keep one watcher', () => {
      startProjectWatcher(project);
      startProjectWatcher(project);

      expect(watch).toHaveBeenCalledTimes(1);
    });
  });
});
