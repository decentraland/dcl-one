import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTransport, RPC } from '@dcl/mini-rpc';

import type { Project } from '/shared/types/projects';
import { isSceneContentPath } from '/shared/writable-path';

import { fs, myLevels } from '#preload';

import { StorageRPC } from './storage';

/** The real store module boots the app on import. */
vi.mock('/@/modules/store', async () => {
  const { createTestStore } = await import('../../../tests/utils/testStore');
  return { store: createTestStore() };
});

const PROJECT = { id: 'project-id', path: '/scenes/my-scene' } as Project;

describe('StorageRPC', () => {
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    vi.mocked(fs.resolveWithin).mockImplementation(async (base, path) => `${base}/${path}`);
    vi.mocked(fs.resolveWritableWithin).mockImplementation(async (base, path) => {
      if (!isSceneContentPath(path)) throw new Error(`The editor cannot modify "${path}"`);
      return `${base}/${path}`;
    });
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    new StorageRPC(host, {}, { project: PROJECT } as never);
    inspector = new RPC('IframeStorage', iframe);
  });

  afterEach(() => {
    vi.mocked(fs.resolveWithin).mockReset();
    vi.mocked(fs.resolveWritableWithin).mockReset();
  });

  it('writes a scene file through the writable check', async () => {
    await inspector.request('write_file', { path: 'scene.json', content: Buffer.from('{}') });

    expect(fs.resolveWritableWithin).toHaveBeenCalledWith('/scenes/my-scene', 'scene.json');
    expect(fs.writeFile).toHaveBeenCalledWith('/scenes/my-scene/scene.json', expect.anything());
  });

  describe('when the inspector saves the scene twice in a row', () => {
    const save = async (options?: { delaySceneWrites?: boolean }) => {
      const host = new InMemoryTransport();
      const iframe = new InMemoryTransport();
      host.connect(iframe);
      iframe.connect(host);
      new StorageRPC(host, {}, { project: PROJECT } as never, options);
      const rpc = new RPC<string, any, any>('IframeStorage', iframe);
      vi.mocked(fs.writeFile).mockClear();
      const path = 'assets/scene/main.composite';
      await rpc.request('write_file', { path, content: Buffer.from('1') });
      await rpc.request('write_file', { path, content: Buffer.from('2') });
    };

    it('holds the writes by default', async () => {
      await save();
      expect(fs.writeFile).not.toHaveBeenCalled();
    });

    it('writes each at once when a server builds from the file', async () => {
      await save({ delaySceneWrites: false });
      expect(fs.writeFile).toHaveBeenCalledTimes(2);
    });
  });

  it.each(['package.json', '.npmrc', 'node_modules/example/index.js'])(
    'refuses to write %s',
    async path => {
      await expect(
        inspector.request('write_file', { path, content: Buffer.from('{}') }),
      ).rejects.toThrow();

      expect(fs.writeFile).not.toHaveBeenCalled();
    },
  );

  it('refuses to delete package configuration', async () => {
    await expect(inspector.request('delete', { path: 'package-lock.json' })).rejects.toThrow();
    await expect(inspector.request('rmdir', { path: '.git' })).rejects.toThrow();

    expect(fs.rm).not.toHaveBeenCalled();
    expect(fs.rmdir).not.toHaveBeenCalled();
  });

  it('still reads package configuration', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('{}'));

    await inspector.request('read_file', { path: 'package.json' });

    expect(fs.resolveWritableWithin).not.toHaveBeenCalled();
    expect(fs.readFile).toHaveBeenCalledWith('/scenes/my-scene/package.json');
  });

  describe('when the inspector works in the folder of the levels that all scenes share', () => {
    beforeEach(() => {
      vi.mocked(myLevels.getPath).mockResolvedValue('/user-data/My Levels');
    });

    it('resolves its paths against that folder and not against the project', async () => {
      await inspector.request('list', { path: '~my-levels' }).catch(() => undefined);
      await inspector.request('write_file', {
        path: '~my-levels/gate/level.json',
        content: Buffer.from('{}'),
      });

      expect(fs.resolveWithin).toHaveBeenCalledWith('/user-data/My Levels', '');
      expect(fs.resolveWritableWithin).toHaveBeenCalledWith(
        '/user-data/My Levels',
        'gate/level.json',
      );
    });

    it('keeps a folder of the project whose name only starts the same in the project', async () => {
      await inspector.request('exists', { path: '~my-levels-old/a.txt' });

      expect(fs.resolveWithin).toHaveBeenCalledWith('/scenes/my-scene', '~my-levels-old/a.txt');
    });

    it('keeps a folder of the project called my-levels in the project', async () => {
      await inspector.request('exists', { path: 'my-levels/a.txt' });

      expect(fs.resolveWithin).toHaveBeenCalledWith('/scenes/my-scene', 'my-levels/a.txt');
    });

    it('moves a folder and sends one to the trash', async () => {
      await inspector.request('move', { from: '~my-levels/~new-1', to: '~my-levels/gate' });
      await inspector.request('trash', { path: '~my-levels/gate' });

      expect(fs.rename).toHaveBeenCalledWith(
        '/user-data/My Levels/~new-1',
        '/user-data/My Levels/gate',
      );
      expect(fs.trash).toHaveBeenCalledWith('/user-data/My Levels/gate');
    });

    it('refuses to move or trash the whole folder', async () => {
      await expect(inspector.request('trash', { path: '~my-levels' })).rejects.toThrow();
      await expect(
        inspector.request('move', { from: '~my-levels', to: '~my-levels/gate' }),
      ).rejects.toThrow();

      expect(fs.trash).not.toHaveBeenCalled();
      expect(fs.rename).not.toHaveBeenCalled();
    });
  });

  it('refuses to move a file over package configuration', async () => {
    await expect(
      inspector.request('move', { from: 'assets/a.json', to: 'package.json' }),
    ).rejects.toThrow();

    expect(fs.rename).not.toHaveBeenCalled();
  });

  it('reads only the byte range the inspector asks for', async () => {
    vi.mocked(fs.readFileRange).mockResolvedValue(Buffer.from('glTF'));

    const bytes = await inspector.request('read_file_range', {
      path: 'assets/suit.glb',
      offset: 0,
      length: 4,
    });

    expect(Buffer.from(bytes).toString()).toBe('glTF');
    expect(fs.resolveWithin).toHaveBeenCalledWith('/scenes/my-scene', 'assets/suit.glb');
    expect(fs.readFileRange).toHaveBeenCalledWith('/scenes/my-scene/assets/suit.glb', 0, 4);
    expect(fs.readFile).not.toHaveBeenCalled();
  });
});
