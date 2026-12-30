import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

import { LOCALES } from '../types/translation';

const { electronLanguages } = createRequire(import.meta.url)('../../electron-builder.cjs');

it('should package the files Electron has for every language of the app', () => {
  expect([...electronLanguages].sort()).toEqual([...LOCALES].sort());
});
