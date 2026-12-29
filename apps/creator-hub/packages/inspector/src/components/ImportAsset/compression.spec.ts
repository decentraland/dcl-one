import { describe, expect, it, vi } from 'vitest';

import { readModelHeader, unsupportedCompressionMessage } from './compression';
import { isModelAsset } from './types';
import { processAssets } from './utils';

const validateBytes = vi.hoisted(() => vi.fn());
vi.mock('@dcl/gltf-validator-ts', () => ({ validateBytes }));

const MESSAGE = 'Meshopt compression is not supported. Export the model without it.';

/** A `.glb` with the given JSON and a binary chunk that is never read. */
function glb(json: object): Uint8Array<ArrayBuffer> {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = text.length + ((4 - (text.length % 4)) % 4);
  const bytes = new Uint8Array(12 + 8 + jsonLength + 8 + 4);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, bytes.length, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  bytes.fill(0x20, 20, 20 + jsonLength);
  bytes.set(text, 20);
  view.setUint32(20 + jsonLength, 4, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  return bytes;
}

const meshopt = { asset: { version: '2.0' }, extensionsRequired: ['EXT_meshopt_compression'] };

describe('when reading the header of a model', () => {
  it('should read the JSON chunk of a .glb', async () => {
    const header = await readModelHeader(new File([glb(meshopt)], 'rock.glb'));
    expect(header).toEqual(meshopt);
  });

  it('should read a .gltf', async () => {
    const header = await readModelHeader(new File([JSON.stringify(meshopt)], 'rock.gltf'));
    expect(header).toEqual(meshopt);
  });

  it('should read nothing from a file that is not a model', async () => {
    expect(await readModelHeader(new File(['not a model'], 'rock.glb'))).toBeUndefined();
    expect(await readModelHeader(new File([], 'rock.glb'))).toBeUndefined();
  });
});

describe('when checking the compression a model requires', () => {
  it('should refuse a model that requires meshopt compression', () => {
    expect(unsupportedCompressionMessage(meshopt)).toBe(MESSAGE);
    expect(unsupportedCompressionMessage({ extensionsRequired: ['KHR_meshopt_compression'] })).toBe(
      MESSAGE,
    );
  });

  it('should accept a model that requires compression the explorers decode, or none', () => {
    const decoded = ['KHR_draco_mesh_compression', 'KHR_mesh_quantization', 'KHR_texture_basisu'];
    expect(unsupportedCompressionMessage({ extensionsRequired: decoded })).toBeUndefined();
    expect(unsupportedCompressionMessage({})).toBeUndefined();
    expect(unsupportedCompressionMessage(undefined)).toBeUndefined();
  });

  it('should accept a model that only offers meshopt beside an uncompressed fallback', () => {
    const header = { extensionsUsed: ['EXT_meshopt_compression'] };
    expect(unsupportedCompressionMessage(header)).toBeUndefined();
  });
});

describe('when processing a dropped model that requires meshopt compression', () => {
  it('should refuse it before it is validated', async () => {
    validateBytes.mockClear();

    const [asset, ...rest] = await processAssets([new File([glb(meshopt)], 'rock.glb')]);

    expect(asset.error).toEqual({ type: 'compression', message: MESSAGE });
    expect(rest).toEqual([]);
    expect(validateBytes).not.toHaveBeenCalled();
  });

  it('should keep the files it names as its own', async () => {
    const gltf = {
      ...meshopt,
      buffers: [{ uri: 'rock.bin' }, { uri: 'data:application/octet-stream;base64,AAAA' }],
      images: [{ uri: 'rock.png' }],
    };

    const assets = await processAssets([
      new File([JSON.stringify(gltf)], 'rock.gltf'),
      new File([new Uint8Array(4)], 'rock.bin'),
      new File([new Uint8Array(4)], 'rock.png'),
    ]);

    expect(assets).toHaveLength(1);
    const [model] = assets;
    expect(model.error?.type).toBe('compression');
    expect(isModelAsset(model) && model.buffers.map($ => $.blob.name)).toEqual(['rock.bin']);
    expect(isModelAsset(model) && model.images.map($ => $.blob.name)).toEqual(['rock.png']);
  });
});
