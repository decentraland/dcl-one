import { existsSync, readdirSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';

const ITEMS = resolve(__dirname, '../packs/smart_items/assets');
const items = readdirSync(ITEMS).filter(item => existsSync(resolve(ITEMS, item, 'data.json')));

function readVersion(item: string, file: string) {
  return JSON.parse(readFileSync(resolve(ITEMS, item, file), 'utf8')).version;
}

describe('when a smart item is listed in the catalog', () => {
  it.each(items)('should give %s one version in its data and its composite', item => {
    const version = readVersion(item, 'data.json');

    expect(Number.isInteger(version) && version >= 1).toBe(true);
    expect(readVersion(item, 'composite.json')).toBe(version);
  });
});
