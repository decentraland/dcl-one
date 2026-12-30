import { dirname, relative, resolve } from 'node:path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  TRADITIONAL_CHINESE,
  translationProblem,
} from '../../../../creator-hub/shared/translation-catalog';
import { LOCALES } from '../../../../creator-hub/shared/types/translation';
import { parseSource, uiTexts } from '../../../scripts/ui-texts';
import * as catalogs from './locales';

const FIX = 'Run `pnpm run translate` in packages/creator-hub (see docs/translations.md)';
const WRAP =
  'Show these texts with `t()` from lib/i18n, or write `// untranslated: <why>` above one that is not for the user';

const { texts, missed } = uiTexts();

describe('editor translations', () => {
  it('should pass every text of the UI through t()', () => {
    expect(
      missed.map(({ file, line, text }) => `${file}:${line} ${text}`),
      WRAP,
    ).toEqual([]);
  });

  it('should have valid English messages', () => {
    const invalid = [...texts]
      .filter(([, { formatted }]) => formatted)
      .map(([text]) => [text, translationProblem(text, text)])
      .filter(([, problem]) => problem);

    expect(invalid).toEqual([]);
  });

  it('should have the languages of the Creator Hub', () => {
    expect(Object.keys(catalogs).sort()).toEqual(LOCALES.filter(locale => locale !== 'en').sort());
  });

  describe.each(Object.entries(catalogs))('%s', (_, catalog) => {
    const translations: Record<string, string> = catalog;

    it('should translate every English text and keep its placeholders', () => {
      const problems = [...texts]
        .map(([text, { formatted }]) => [
          text,
          translationProblem(text, translations[text], formatted),
        ])
        .filter(([, problem]) => problem);

      expect(problems, FIX).toEqual([]);
    });

    it('should not carry texts the editor no longer has', () => {
      expect(
        Object.keys(translations).filter(text => !texts.has(text)),
        FIX,
      ).toEqual([]);
    });
  });

  it('should write Chinese in Simplified characters', () => {
    const traditional = Object.entries(catalogs.zh).filter(([, text]) =>
      TRADITIONAL_CHINESE.test(text),
    );

    expect(traditional).toEqual([]);
  });
});

/** The source files that load when `entry` does. */
function loadedBy(entry: string): string[] {
  const files = [resolve(__dirname, '../..', entry)];
  for (const file of files) {
    if (!/\.tsx?$/.test(file)) continue;
    for (const node of parseSource(readFileSync(file, 'utf8'), file).body) {
      if (!node.source?.value.startsWith('.')) continue;
      if (node.importKind === 'type' || node.exportKind === 'type') continue;
      const path = resolve(dirname(file), node.source.value);
      const found = [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`].find(
        candidate => existsSync(candidate) && statSync(candidate).isFile(),
      );
      if (found && !files.includes(found)) files.push(found);
    }
  }
  return files.map(file => relative(resolve(__dirname, '../..'), file));
}

describe('code that runs outside the page of the editor', () => {
  // The Node bundle is published without React and `intl-messageformat`, and a worker has no language.
  it.each([
    'tooling-entrypoint.ts',
    'lib/tools/terrain/worker.ts',
    'lib/tools/blocks/combine-worker.ts',
  ])('should not load the translations in %s', entry => {
    const files = loadedBy(entry);

    expect(files.length).toBeGreaterThan(1);
    expect(files).not.toContain('lib/i18n/index.ts');
  });
});
