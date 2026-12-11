import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { openExternal, openInEditor, projectDir } = vi.hoisted(() => ({
  openExternal: vi.fn(async () => undefined),
  openInEditor: vi.fn(async () => undefined),
  projectDir: { current: null as string | null },
}));

vi.mock('electron', () => ({ shell: { openExternal } }));
vi.mock('../src/modules/code', () => ({ open: openInEditor }));
vi.mock('../src/modules/mcp-discovery', () => ({ getOpenProjectDir: () => projectDir.current }));
import { openProjectFile } from '../src/modules/ai-open-file';

describe('openProjectFile', () => {
  let tmp: string;
  let scene: string;

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-open-file-')));
    scene = path.join(tmp, 'my scene');
    fs.mkdirSync(path.join(scene, 'design'), { recursive: true });
    fs.mkdirSync(path.join(scene, 'promote'));
    fs.writeFileSync(path.join(scene, 'design', 'gdd.md'), '# GDD');
    fs.writeFileSync(path.join(scene, 'design', 'play test.md'), '# Notes');
    fs.writeFileSync(path.join(scene, 'promote', 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(tmp, 'outside.md'), 'secret');
    fs.symlinkSync(path.join(tmp, 'outside.md'), path.join(scene, 'design', 'link.md'));
  });

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  beforeEach(() => {
    projectDir.current = scene;
    openExternal.mockClear();
    openInEditor.mockClear();
  });

  it('should open a document of the scene in the code editor', async () => {
    await openProjectFile('design/gdd.md');
    expect(openInEditor).toHaveBeenCalledExactlyOnceWith(path.join(scene, 'design', 'gdd.md'));
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('should open a page of the scene in the browser', async () => {
    const page = path.join(scene, 'promote', 'index.html');
    await openProjectFile('promote/index.html');
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(pathToFileURL(page).href);
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it('should accept an encoded path, an absolute path and a file URL', async () => {
    const notes = path.join(scene, 'design', 'play test.md');
    await openProjectFile('design/play%20test.md#top');
    await openProjectFile(notes);
    await openProjectFile(pathToFileURL(notes).href);
    expect(openInEditor.mock.calls).toEqual([[notes], [notes], [notes]]);
  });

  it('should refuse a path outside the scene', async () => {
    await expect(openProjectFile('../outside.md')).rejects.toThrow();
    await expect(openProjectFile(path.join(tmp, 'outside.md'))).rejects.toThrow();
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it('should refuse a link inside the scene that leads out of it', async () => {
    await expect(openProjectFile('design/link.md')).rejects.toThrow();
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it('should refuse a folder and a missing file', async () => {
    await expect(openProjectFile('design')).rejects.toThrow();
    await expect(openProjectFile('design/missing.md')).rejects.toThrow();
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it('should refuse while no scene is open', async () => {
    projectDir.current = null;
    await expect(openProjectFile('design/gdd.md')).rejects.toThrow('No scene is open');
  });
});
