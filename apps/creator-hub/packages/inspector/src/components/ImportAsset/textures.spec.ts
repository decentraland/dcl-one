import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BaseAsset, ModelAsset } from './types';
import {
  findTextureIssues,
  fitTextureSide,
  getTextureTools,
  readImageSize,
  resizeModelTextures,
  type ResizeTextures,
} from './textures';

const host = vi.hoisted(() => ({
  client: undefined as unknown,
  parentUrl: null as string | null,
  create: (_origin: string) => {},
}));

vi.mock('../../lib/logic/config', () => ({
  getConfig: () => ({ dataLayerRpcParentUrl: host.parentUrl }),
}));
vi.mock('../../lib/rpc/scene', () => ({
  getSceneClient: () => host.client,
  createIframeScene: (origin: string) => host.create(origin),
}));

/** A PNG as far as its header goes: the signature and the size, then filler up to `length`. */
function png(width: number, height: number, length = 32): Uint8Array {
  const bytes = new Uint8Array(length).fill(7);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

/** A JPEG as far as its frame header goes, behind an application segment. */
function jpeg(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(40);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  bytes.set([0xff, 0xc0, 0x00, 0x11, 0x08], 20);
  const view = new DataView(bytes.buffer);
  view.setUint16(25, height);
  view.setUint16(27, width);
  return bytes;
}

type View = { buffer: number; byteOffset: number; byteLength: number };

/** A `.glb` whose binary chunk is the given parts, one buffer view each, in order. */
function glb(parts: Uint8Array[], images: number[], extra: object = {}): Uint8Array {
  const views: View[] = [];
  let offset = 0;
  for (const part of parts) {
    views.push({ buffer: 0, byteOffset: offset, byteLength: part.length });
    offset += part.length + ((4 - (part.length % 4)) % 4);
  }
  const bin = new Uint8Array(offset);
  parts.forEach((part, index) => bin.set(part, views[index].byteOffset));
  const json = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: views,
    images: images.map(view => ({ bufferView: view, mimeType: 'image/png' })),
    ...extra,
  };
  let text = JSON.stringify(json);
  text += ' '.repeat((4 - (text.length % 4)) % 4);
  const encoded = new TextEncoder().encode(text);
  const bytes = new Uint8Array(28 + encoded.length + bin.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, encoded.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.set(encoded, 20);
  view.setUint32(20 + encoded.length, bin.length, true);
  view.setUint32(24 + encoded.length, 0x004e4942, true);
  bytes.set(bin, 28 + encoded.length);
  return bytes;
}

function readGlb(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
  const binLength = view.getUint32(20 + jsonLength, true);
  const bin = bytes.subarray(28 + jsonLength, 28 + jsonLength + binLength);
  const part = (index: number) => {
    const { byteOffset, byteLength } = json.bufferViews[index] as View;
    return bin.subarray(byteOffset, byteOffset + byteLength);
  };
  return { json, bin, part, declaredLength: view.getUint32(8, true), jsonLength };
}

const file = (bytes: Uint8Array, name: string) => new File([bytes as BlobPart], name);

const asset = (bytes: Uint8Array, name: string): BaseAsset => {
  const [base, extension] = name.split('.');
  return { blob: file(bytes, name), name: base, extension };
};

const model = (bytes: Uint8Array, name: string, images: BaseAsset[] = []): ModelAsset => ({
  ...asset(bytes, name),
  gltf: {} as ModelAsset['gltf'],
  buffers: [],
  images,
});

const bytesOf = async (blob: File) => new Uint8Array(await blob.arrayBuffer());

describe('fitTextureSide', () => {
  it.each([
    [1024, 1024],
    [512, 512],
    [1, 1],
    [2048, 1024],
    [4096, 1024],
    [1000, 1024],
    [700, 512],
    [750, 1024],
    [600, 512],
    [300, 256],
    [3, 4],
    [0, 1],
  ])('should fit a side of %i px to %i px', (side, fit) => {
    expect(fitTextureSide(side)).toBe(fit);
  });
});

describe('readImageSize', () => {
  it('should read the size of a PNG', () => {
    expect(readImageSize(png(2048, 1000))).toEqual({
      width: 2048,
      height: 1000,
      mimeType: 'image/png',
    });
  });

  it('should read the size of a JPEG behind its other segments', () => {
    expect(readImageSize(jpeg(640, 480))).toEqual({
      width: 640,
      height: 480,
      mimeType: 'image/jpeg',
    });
  });

  it('should not read a file of another format', () => {
    expect(readImageSize(new TextEncoder().encode('RIFF....WEBPVP8 ........'))).toBeUndefined();
  });

  it('should not read a file cut short', () => {
    expect(readImageSize(new Uint8Array([0xff, 0xd8, 0xff]))).toBeUndefined();
  });
});

describe('findTextureIssues', () => {
  describe('when a .glb stores a texture larger than the limit', () => {
    it('should name it with the size it gets', async () => {
      const bytes = glb([png(2048, 2048)], [0]);

      await expect(findTextureIssues(model(bytes, 'rock.glb'))).resolves.toEqual([
        { name: 'image 0', width: 2048, height: 2048, fitWidth: 1024, fitHeight: 1024 },
      ]);
    });
  });

  describe('when a .glb stores a texture whose sides are not powers of two', () => {
    it('should name it with the nearest fitting size', async () => {
      const bytes = glb([png(1000, 600)], [0]);

      const [issue] = await findTextureIssues(model(bytes, 'rock.glb'));

      expect(issue).toMatchObject({ fitWidth: 1024, fitHeight: 512 });
    });
  });

  describe('when a .glb declares no buffer for its binary chunk', () => {
    it('should name none', async () => {
      const bytes = glb([png(2048, 2048)], [0], { buffers: undefined });

      await expect(findTextureIssues(model(bytes, 'rock.glb'))).resolves.toEqual([]);
    });
  });

  describe('when every texture of a .glb fits', () => {
    it('should name none', async () => {
      const bytes = glb([png(1024, 512), png(64, 64)], [0, 1]);

      await expect(findTextureIssues(model(bytes, 'rock.glb'))).resolves.toEqual([]);
    });
  });

  describe('when two images of a .glb share the same bytes', () => {
    it('should name the texture once', async () => {
      const bytes = glb([png(2048, 2048)], [0, 0]);

      await expect(findTextureIssues(model(bytes, 'rock.glb'))).resolves.toHaveLength(1);
    });
  });

  describe('when a .gltf names an image file that breaks the limits', () => {
    it('should name that file', async () => {
      const gltf = model(new TextEncoder().encode('{}'), 'rock.gltf', [
        asset(png(4096, 4096), 'wood.png'),
        asset(jpeg(512, 512), 'bark.jpg'),
      ]);

      await expect(findTextureIssues(gltf)).resolves.toEqual([
        { name: 'wood.png', width: 4096, height: 4096, fitWidth: 1024, fitHeight: 1024 },
      ]);
    });
  });

  describe('when the file is not a readable .glb', () => {
    it('should name none', async () => {
      await expect(findTextureIssues(model(new Uint8Array(40), 'rock.glb'))).resolves.toEqual([]);
    });
  });
});

describe('resizeModelTextures', () => {
  // The resized texture is a PNG of the asked size, of a length that makes what follows move.
  const resize = vi.fn<ResizeTextures>(async textures =>
    textures.map(({ width, height }) => png(width, height, 27)),
  );
  const asked = () => resize.mock.calls.flatMap(([textures]) => textures);

  beforeEach(() => {
    resize.mockClear();
  });

  describe('when a .glb stores a texture that breaks the limits before its other data', () => {
    const mesh = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const small = png(64, 64, 30);

    const resized = async () => {
      const source = model(glb([png(2048, 1000, 41), mesh, small], [0, 2]), 'rock.glb');
      const result = await resizeModelTextures(source, resize);
      return readGlb(await bytesOf(result.blob));
    };

    it('should ask for that texture alone, at its fitting size', async () => {
      await resized();

      expect(resize).toHaveBeenCalledTimes(1);
      expect(asked()).toEqual([
        { data: expect.any(Uint8Array), width: 1024, height: 1024, alpha: 'data' },
      ]);
      expect(readImageSize(asked()[0].data)).toMatchObject({ width: 2048, height: 1000 });
    });

    it('should store the resized texture in its place', async () => {
      const { part } = await resized();

      expect(readImageSize(part(0))).toMatchObject({ width: 1024, height: 1024 });
      expect(part(0)).toHaveLength(27);
    });

    it('should keep the data after it intact, still aligned to 4 bytes', async () => {
      const { part, json } = await resized();

      expect([...part(1)]).toEqual([...mesh]);
      expect([...part(2)]).toEqual([...small]);
      expect(json.bufferViews.map((view: View) => view.byteOffset % 4)).toEqual([0, 0, 0]);
    });

    it('should state the new lengths of the buffer and the file', async () => {
      const source = model(glb([png(2048, 1000, 41), mesh, small], [0, 2]), 'rock.glb');
      const result = await resizeModelTextures(source, resize);
      const bytes = await bytesOf(result.blob);
      const { json, bin, declaredLength, jsonLength } = readGlb(bytes);

      expect(json.buffers[0].byteLength).toBe(bin.length);
      expect(declaredLength).toBe(bytes.length);
      expect(jsonLength % 4).toBe(0);
      expect(bin.length % 4).toBe(0);
    });

    it('should leave no texture to resize', async () => {
      const source = model(glb([png(2048, 1000, 41), mesh, small], [0, 2]), 'rock.glb');

      const result = await resizeModelTextures(source, resize);

      expect(result.textureIssues).toEqual([]);
      await expect(findTextureIssues(result)).resolves.toEqual([]);
    });
  });

  describe('when a .glb stores two textures that break the limits around its other data', () => {
    it('should move each part by what came before it', async () => {
      const mesh = new Uint8Array([9, 8, 7, 6]);
      const tail = new Uint8Array([5, 4, 3, 2, 1, 0, 1, 2]);
      const source = model(
        glb([png(2048, 2048, 50), mesh, png(1500, 1500, 26), tail], [0, 2]),
        'rock.glb',
      );

      const { part } = readGlb(await bytesOf((await resizeModelTextures(source, resize)).blob));

      expect(readImageSize(part(0))).toMatchObject({ width: 1024 });
      expect([...part(1)]).toEqual([...mesh]);
      expect(readImageSize(part(2))).toMatchObject({ width: 1024 });
      expect([...part(3)]).toEqual([...tail]);
    });
  });

  describe('when a .glb stores two textures that break the limits', () => {
    it('should ask for both in one call', async () => {
      const source = model(glb([png(2048, 2048), png(1500, 1500)], [0, 1]), 'rock.glb');

      await resizeModelTextures(source, resize);

      expect(resize).toHaveBeenCalledTimes(1);
      expect(asked()).toHaveLength(2);
    });
  });

  describe('when a .glb declares no buffer for its binary chunk', () => {
    it('should hand the same file back without asking for a resize', async () => {
      const source = model(glb([png(2048, 2048)], [0], { buffers: undefined }), 'rock.glb');

      const result = await resizeModelTextures(source, resize);

      expect(result.blob).toBe(source.blob);
      expect(resize).not.toHaveBeenCalled();
    });
  });

  describe('when every texture of a .glb fits', () => {
    it('should hand the same file back without asking for a resize', async () => {
      const source = model(glb([png(512, 512)], [0]), 'rock.glb');

      const result = await resizeModelTextures(source, resize);

      expect(result.blob).toBe(source.blob);
      expect(resize).not.toHaveBeenCalled();
    });
  });

  describe('when the resize answers for fewer textures than it was asked', () => {
    it('should fail, so the model is not written with a texture missing', async () => {
      const source = model(glb([png(2048, 2048), png(1500, 1500)], [0, 1]), 'rock.glb');

      await expect(resizeModelTextures(source, async () => [png(1024, 1024)])).rejects.toThrow();
    });
  });

  // Alpha weighs the colour in a resize only where it is how much of the pixel shows.
  describe('when a texture is the base colour of a material', () => {
    const material = (alphaMode?: string) => ({
      textures: [{ source: 0 }],
      materials: [{ alphaMode, pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    });
    const alphaAskedFor = async (extra: object) => {
      await resizeModelTextures(model(glb([png(2048, 2048)], [0], extra), 'rock.glb'), resize);
      return asked()[0].alpha;
    };

    it('should have its alpha taken as coverage when the material blends', async () => {
      await expect(alphaAskedFor(material('BLEND'))).resolves.toBe('coverage');
    });

    it('should have its alpha taken as coverage when the material is masked', async () => {
      await expect(alphaAskedFor(material('MASK'))).resolves.toBe('coverage');
    });

    it('should have its alpha taken as data when the material is opaque', async () => {
      await expect(alphaAskedFor(material('OPAQUE'))).resolves.toBe('data');
      await expect(alphaAskedFor(material())).resolves.toBe('data');
    });
  });

  describe('when a texture is the normal map of a blended material', () => {
    it('should have its alpha taken as data', async () => {
      const extra = {
        textures: [{ source: 0 }],
        materials: [{ alphaMode: 'BLEND', normalTexture: { index: 0 } }],
      };

      await resizeModelTextures(model(glb([png(2048, 2048)], [0], extra), 'rock.glb'), resize);

      expect(asked()[0].alpha).toBe('data');
    });
  });

  describe('when a .gltf names an image file as the base colour of a blended material', () => {
    it('should have its alpha taken as coverage', async () => {
      const json = {
        images: [{ uri: 'Leaf Atlas.png' }],
        textures: [{ source: 0 }],
        materials: [
          { alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
        ],
      };
      const source = model(new TextEncoder().encode(JSON.stringify(json)), 'tree.gltf', [
        asset(png(2048, 2048), 'Leaf Atlas.png'),
      ]);

      await resizeModelTextures(source, resize);

      expect(asked()[0].alpha).toBe('coverage');
    });
  });

  describe('when a .gltf names image files and one breaks the limits', () => {
    it('should resize that file under its own name and leave the other as it is', async () => {
      const bark = asset(jpeg(512, 512), 'bark.jpg');
      const source = model(new TextEncoder().encode('{}'), 'rock.gltf', [
        asset(png(4096, 300), 'Wood Planks.png'),
        bark,
      ]);

      const result = await resizeModelTextures(source, resize);

      expect(result.blob).toBe(source.blob);
      expect(result.images[0].blob.name).toBe('Wood Planks.png');
      expect(readImageSize(await bytesOf(result.images[0].blob))).toMatchObject({
        width: 1024,
        height: 256,
      });
      expect(result.images[1].blob).toBe(bark.blob);
    });
  });
});

describe('getTextureTools', () => {
  afterEach(() => {
    host.client = undefined;
    vi.useRealTimers();
  });

  describe('when no host is connected', () => {
    it('should have no tools to offer', async () => {
      await expect(getTextureTools()).resolves.toBeUndefined();
    });
  });

  describe('when the inspector runs in a host whose client is not set up yet', () => {
    afterEach(() => {
      host.parentUrl = null;
      host.create = () => {};
    });

    it('should set the client up and ask it', async () => {
      host.parentUrl = 'http://localhost:5173';
      host.create = origin => {
        host.client = {
          getTextureTools: async () => ({ installed: true, downloadSizeMb: 20, origin }),
        };
      };

      await expect(getTextureTools()).resolves.toEqual({
        installed: true,
        downloadSizeMb: 20,
        origin: 'http://localhost:5173',
      });
    });
  });

  describe('when the host answers', () => {
    it('should hand its answer back', async () => {
      host.client = { getTextureTools: async () => ({ installed: false, downloadSizeMb: 20 }) };

      await expect(getTextureTools()).resolves.toEqual({ installed: false, downloadSizeMb: 20 });
    });
  });

  describe('when the host does not know the request', () => {
    it('should have no tools to offer', async () => {
      host.client = { getTextureTools: () => Promise.reject(new Error('unknown method')) };

      await expect(getTextureTools()).resolves.toBeUndefined();
    });
  });

  describe('when the first request is lost', () => {
    it('should ask again and hand back the answer', async () => {
      vi.useFakeTimers();
      const ask = vi
        .fn()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue({ installed: true, downloadSizeMb: 20 });
      host.client = { getTextureTools: ask };

      const tools = getTextureTools();
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(tools).resolves.toEqual({ installed: true, downloadSizeMb: 20 });
      expect(ask).toHaveBeenCalledTimes(2);
    });
  });

  describe('when the host never answers', () => {
    it('should stop asking after 5 seconds', async () => {
      vi.useFakeTimers();
      const ask = vi.fn(() => new Promise(() => {}));
      host.client = { getTextureTools: ask };

      const tools = getTextureTools();
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(tools).resolves.toBeUndefined();
      expect(ask).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ask).toHaveBeenCalledTimes(5);
    });
  });
});
