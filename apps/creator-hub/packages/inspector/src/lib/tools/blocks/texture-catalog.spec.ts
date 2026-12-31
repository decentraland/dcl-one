import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { readImageInfo, textureProblem } from '../terrain/image';
import { DEFAULT_UV, resizedUv } from './surface';
import { TEXTURE_GROUPS, blockTexture, textureOfFile } from './texture-catalog';

const FOLDER = resolve(__dirname, 'textures');
const images = readdirSync(FOLDER).filter(name => name.endsWith('.jpg'));

describe('the textures for blocks', () => {
  it('should have a number key for each, and no id twice', () => {
    const ids = TEXTURE_GROUPS.flatMap(group => group.textures.map(t => t.id));
    expect(new Set(ids).size).toBe(ids.length);
    for (const { textures } of TEXTURE_GROUPS) expect(textures.length).toBeLessThanOrEqual(9);
  });

  it('should offer every image of the folder, with where it comes from', () => {
    const licences = readFileSync(resolve(FOLDER, 'README.md'), 'utf8');
    for (const name of images) {
      expect(blockTexture(name.replace('.jpg', '')), name).toBeDefined();
      expect(licences).toContain(`\`${name}\``);
    }
  });

  it.each(images)('should have %s ready for a scene as it is', name => {
    const bytes = new Uint8Array(readFileSync(resolve(FOLDER, name)));
    expect(readImageInfo(bytes)).toMatchObject({ width: 512, height: 512, format: 'jpg' });
    expect(textureProblem(name, bytes)).toBeNull();
  });

  it('should tell which one a saved file is', () => {
    expect(textureOfFile('red-brick-0123456789abcdef.jpg')?.id).toBe('red-brick');
    expect(textureOfFile('my-red-brick-0123456789abcdef.jpg')).toBeUndefined();
    expect(textureOfFile(undefined)).toBeUndefined();
  });
});

describe('when another texture takes the place of one', () => {
  it('should come at its own size, unless the creator sized the one before', () => {
    expect(resizedUv(undefined, 2, 1)).toEqual({ ...DEFAULT_UV, scale: [1, 1] });
    const sized = { ...DEFAULT_UV, scale: [0.5, 1] as [number, number] };
    expect(resizedUv(sized, 1, 3)).toBe(sized);
  });
});
