import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearUnusedLevelFiles,
  deleteUnusedLevelFiles,
  ignoreUnusedLevelFiles,
  unusedLevelFiles,
} from '../src/modules/level-files';

const hash = (n: number) => String(n).padStart(16, '0');
const block = (n: number) => `assets/level/block-${hash(n)}.glb`;
const texture = (n: number) => `assets/level/brick-${hash(n)}.jpg`;

let dir: string;
const write = (file: string, content = '') => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
};
const dclignore = () => fs.readFileSync(path.join(dir, '.dclignore'), 'utf8');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-level-files-'));
  write('.dclignore', '.*\n*.md');
  write('assets/scene/main.composite', `{"src":"${block(1)}"}`);
  write('src/index.ts', `const door = '${block(2)}'`);
  write('custom/item/composite.json', `{"src":"${block(3)}"}`);
  write('bin/index.js', block(4));
  write('assets/level/readme.txt');
  write(block(1), `glb ${path.basename(texture(1))}`);
  for (const n of [2, 3]) write(block(n));
  write(block(4), `glb ${path.basename(texture(2))}`);
  write(texture(1));
  write(texture(2));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('when a scene has level editor files', () => {
  it('should find those no composite, code, item or kept block names', () => {
    expect(unusedLevelFiles(dir).sort()).toEqual([block(4), texture(2)]);
  });

  it('should list them in .dclignore, once, and leave the creator’s lines as they were', () => {
    ignoreUnusedLevelFiles(dir);
    const listed = dclignore();
    expect(listed).toContain(`${block(4)}\n`);
    expect(listed).toContain(`${texture(2)}\n`);
    expect(listed).not.toContain(block(1));

    ignoreUnusedLevelFiles(dir);
    expect(dclignore()).toBe(listed);

    clearUnusedLevelFiles(dir);
    expect(dclignore()).toBe('.*\n*.md\n');
  });

  it('should delete the unused ones, but none written just now', () => {
    const old = new Date(Date.now() - 3_600_000);
    for (const file of [block(1), block(4)]) fs.utimesSync(path.join(dir, file), old, old);
    deleteUnusedLevelFiles(dir);
    const left = fs.readdirSync(path.join(dir, 'assets/level')).map(f => `assets/level/${f}`);
    expect(left).not.toContain(block(4));
    expect(left).toEqual(expect.arrayContaining([block(1), block(2), block(3), texture(2)]));
  });

  it('should keep lines written after the list', () => {
    ignoreUnusedLevelFiles(dir);
    fs.appendFileSync(path.join(dir, '.dclignore'), 'notes\n');
    clearUnusedLevelFiles(dir);
    expect(dclignore()).toBe('.*\n*.md\nnotes\n');
  });
});

describe('when a scene has none', () => {
  it('should leave .dclignore alone', () => {
    fs.rmSync(path.join(dir, 'assets/level'), { recursive: true });
    ignoreUnusedLevelFiles(dir);
    expect(dclignore()).toBe('.*\n*.md');
  });
});
