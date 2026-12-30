import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearUnusedBlocksFiles,
  deleteUnusedBlocksFiles,
  ignoreUnusedBlocksFiles,
  unusedBlocksFiles,
  withoutUnusedBlocksFiles,
} from '../src/modules/blocks-files';

const hash = (n: number) => String(n).padStart(16, '0');
const block = (n: number) => `assets/blocks/block-${hash(n)}.glb`;
const texture = (n: number) => `assets/blocks/brick-${hash(n)}.jpg`;

let dir: string;
const write = (file: string, content = '') => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
};
const dclignore = () => fs.readFileSync(path.join(dir, '.dclignore'), 'utf8');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-blocks-files-'));
  write('.dclignore', '.*\n*.md');
  write('assets/scene/main.composite', `{"src":"${block(1)}"}`);
  write('src/index.ts', `const door = '${block(2)}'`);
  write('custom/item/composite.json', `{"src":"${block(3)}"}`);
  write('bin/index.js', block(4));
  write('assets/blocks/readme.txt');
  write(block(1), `glb ${path.basename(texture(1))}`);
  for (const n of [2, 3]) write(block(n));
  write(block(4), `glb ${path.basename(texture(2))}`);
  write(texture(1));
  write(texture(2));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('when a scene has Blocks files', () => {
  it('should find those no composite, code, item or kept block names', () => {
    expect(unusedBlocksFiles(dir).sort()).toEqual([block(4), texture(2)]);
  });

  it('should list them in .dclignore, once, and leave the creator’s lines as they were', () => {
    ignoreUnusedBlocksFiles(dir);
    const listed = dclignore();
    expect(listed).toContain(`${block(4)}\n`);
    expect(listed).toContain(`${texture(2)}\n`);
    expect(listed).not.toContain(block(1));

    ignoreUnusedBlocksFiles(dir);
    expect(dclignore()).toBe(listed);

    clearUnusedBlocksFiles(dir);
    expect(dclignore()).toBe('.*\n*.md');
  });

  it.each(['', '*.md', '*.md\n', '*.md\r\n', '*.md\n\n'])(
    'should leave a .dclignore of %j as it was, to the last line break',
    content => {
      write('.dclignore', content);
      ignoreUnusedBlocksFiles(dir);
      expect(dclignore()).not.toBe(content);
      clearUnusedBlocksFiles(dir);
      expect(dclignore()).toBe(content);
    },
  );

  it('should delete the unused ones, but none written just now', () => {
    const old = new Date(Date.now() - 3_600_000);
    for (const file of [block(1), block(4)]) fs.utimesSync(path.join(dir, file), old, old);
    deleteUnusedBlocksFiles(dir);
    const left = fs.readdirSync(path.join(dir, 'assets/blocks')).map(f => `assets/blocks/${f}`);
    expect(left).not.toContain(block(4));
    expect(left).toEqual(expect.arrayContaining([block(1), block(2), block(3), texture(2)]));
  });

  const age = () => {
    const old = new Date(Date.now() - 3_600_000);
    for (const n of [1, 2, 3, 4]) fs.utimesSync(path.join(dir, block(n)), old, old);
  };
  const left = () => fs.readdirSync(path.join(dir, 'assets/blocks')).length;

  it('should keep what only an unsaved blueprint names, but leave it out of a deploy', () => {
    const blueprint = JSON.stringify({ src: block(4) });
    write('.editor/blueprints/lamp.json', JSON.stringify({ base: '1', blueprint }));
    age();
    const before = left();
    deleteUnusedBlocksFiles(dir);
    expect(left()).toBe(before);
    expect(ignoreUnusedBlocksFiles(dir).sort()).toEqual([block(4), texture(2)]);
  });

  it.each([
    ['the main composite is empty', () => write('assets/scene/main.composite', '')],
    ['the main composite is cut short', () => write('assets/scene/main.composite', '{"src":"')],
    ['the main composite is gone', () => fs.rmSync(path.join(dir, 'assets/scene/main.composite'))],
    ['an item’s composite is cut short', () => write('custom/item/composite.json', '{')],
  ])('should keep every file when %s', (_, damage) => {
    damage();
    age();
    const before = left();
    deleteUnusedBlocksFiles(dir);
    expect(left()).toBe(before);
    expect(unusedBlocksFiles(dir)).toEqual([]);
  });

  describe('and folders of it are links', () => {
    let shared: string;
    const link = (from: string, to: string) => fs.symlinkSync(to, path.join(dir, from), 'junction');
    beforeEach(() => {
      shared = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-blocks-shared-'));
    });
    afterEach(() => fs.rmSync(shared, { recursive: true, force: true }));

    it('should keep a block that only code behind a link names', () => {
      fs.writeFileSync(path.join(shared, 'gate.ts'), `const gate = '${block(4)}'`);
      link('lib', shared);
      expect(unusedBlocksFiles(dir)).toEqual([]);
    });

    it('should leave the files behind a link alone, and not follow one back up', () => {
      fs.cpSync(path.join(dir, 'assets/blocks'), shared, { recursive: true });
      fs.rmSync(path.join(dir, 'assets/blocks'), { recursive: true });
      link('assets/blocks', shared);
      link('src/scene', dir);
      expect(unusedBlocksFiles(dir)).toEqual([]);
    });
  });

  it('should keep lines written after the list', () => {
    ignoreUnusedBlocksFiles(dir);
    fs.appendFileSync(path.join(dir, '.dclignore'), 'notes\n');
    clearUnusedBlocksFiles(dir);
    expect(dclignore()).toBe('.*\n*.md\nnotes\n');
  });
});

describe('when a scene has none', () => {
  it('should leave .dclignore alone', () => {
    fs.rmSync(path.join(dir, 'assets/blocks'), { recursive: true });
    ignoreUnusedBlocksFiles(dir);
    expect(dclignore()).toBe('.*\n*.md');
  });
});

describe('when a deploy collects the files of a scene', () => {
  const discard = vi.fn(async () => {});
  const ignored = () => dclignore().includes(block(4));
  beforeEach(() => discard.mockClear());

  it('should leave the unused ones out only while it collects', async () => {
    const collect = vi.fn(async () => ignored());
    await expect(withoutUnusedBlocksFiles(dir, collect, discard)).resolves.toBe(true);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(discard).not.toHaveBeenCalled();
    expect(ignored()).toBe(false);
  });

  it('should collect again with nothing left out when an edit saved then brings one back', async () => {
    const collect = vi.fn(async () => {
      const without = ignored();
      // Another length: both writes can fall within one tick of the file's clock.
      if (without) write('assets/scene/main.composite', `{ "src": "${block(4)}" }`);
      return without ? 'first' : 'second';
    });
    await expect(withoutUnusedBlocksFiles(dir, collect, discard)).resolves.toBe('second');
    expect(discard).toHaveBeenCalledWith('first');
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it('should collect once when the build writes its own output', async () => {
    const collect = vi.fn(async () => write('bin/index.js', 'built'));
    await withoutUnusedBlocksFiles(dir, collect, discard);
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('should restore .dclignore when the collection fails', async () => {
    const failing = withoutUnusedBlocksFiles(
      dir,
      () => Promise.reject(new Error('build')),
      discard,
    );
    await expect(failing).rejects.toThrow('build');
    expect(ignored()).toBe(false);
  });
});
