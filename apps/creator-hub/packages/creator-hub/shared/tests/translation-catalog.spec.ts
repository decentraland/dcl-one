import { describe, expect, it } from 'vitest';

import {
  argumentNames,
  changedKeys,
  fingerprint,
  toTexts,
  toTree,
  translationProblem,
} from '../translation-catalog';

const english = { menu: { home: 'Home', more: { help: 'Help' } }, title: 'Scenes' };

describe('translation catalog', () => {
  it('should flatten a tree and rebuild it in English order, without texts English lacks', () => {
    const texts = toTexts({ title: 'Escenas', old: 'Viejo', menu: { more: { help: 'Ayuda' } } });

    expect(texts).toEqual({ title: 'Escenas', old: 'Viejo', 'menu.more.help': 'Ayuda' });
    expect(JSON.stringify(toTree(english, texts))).toBe(
      JSON.stringify({ menu: { more: { help: 'Ayuda' } }, title: 'Escenas' }),
    );
  });

  it('should find the English texts that are new or changed since they were recorded', () => {
    const recorded = {
      'menu.home': fingerprint('Home'),
      'menu.more.help': fingerprint('Support'),
    };

    expect(changedKeys(toTexts(english), recorded, 'es')).toEqual(['menu.more.help', 'title']);
  });

  it('should wait only for the languages without a translation of the new English text', () => {
    const recorded = {
      'menu.home': { es: fingerprint('Home'), de: fingerprint('Start') },
      'menu.more.help': fingerprint('Help'),
      title: { es: fingerprint('Scenes') },
    };

    expect(changedKeys(toTexts(english), recorded, 'es')).toEqual([]);
    expect(changedKeys(toTexts(english), recorded, 'de')).toEqual(['menu.home', 'title']);
  });

  it('should list the placeholders and tags of a message, also inside plural branches', () => {
    expect(
      argumentNames('<b>{name}</b>: {count, plural, one {{size} scene} other {# scenes}}'),
    ).toEqual(['b', 'count', 'name', 'size']);
  });

  it.each([
    ['{count} scenes', '{count} escenas', null],
    ['{date}', '{fecha}', 'placeholders are "fecha", not "date"'],
    ['Scenes', undefined, 'no text'],
    ['Scenes', ' ', 'no text'],
    ['{date}', '{date', expect.stringMatching(/^not a valid message/)],
  ])('should check the translation of "%s" as %j', (source, translation, problem) => {
    expect(translationProblem(source, translation)).toEqual(problem);
  });
});
