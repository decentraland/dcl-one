import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const load = async (locale: string) => {
  vi.resetModules();
  vi.doMock('../logic/config', () => ({ getConfig: () => ({ locale }) }));
  vi.doMock('./locales', () => ({
    es: {
      Save: 'Guardar',
      '{count, plural, one {# copy} other {# copies}}':
        '{count, plural, one {# copia} other {# copias}}',
      'Read <b>this</b> now': 'Lee <b>esto</b> ahora',
    },
    de: {},
  }));
  return import('.');
};

describe('i18n', () => {
  let i18n: Awaited<ReturnType<typeof load>>;

  afterEach(() => {
    vi.doUnmock('../logic/config');
    vi.doUnmock('./locales');
    vi.resetModules();
  });

  describe('when the editor opens in Spanish', () => {
    beforeEach(async () => {
      i18n = await load('es');
    });

    it('should show the translation', () => {
      expect(i18n.t('Save')).toBe('Guardar');
    });

    it('should fill a message with its values', () => {
      const message = '{count, plural, one {# copy} other {# copies}}';

      expect(i18n.t(message, { count: 1 })).toBe('1 copia');
      expect(i18n.t(message, { count: 3 })).toBe('3 copias');
    });

    it('should show the English text when it has no translation', () => {
      expect(i18n.t('Open {name}', { name: 'Door' })).toBe('Open Door');
    });

    it('should leave the meaning of a word out of the English text', () => {
      expect(i18n.t('Weight##thickness of a border')).toBe('Weight');
      expect(i18n.t('Weight##{kg}', { kg: 1 })).toBe('Weight');
    });

    it('should leave a text without values as it is written', () => {
      expect(i18n.t('e.g. {{ counter }} += 1')).toBe('e.g. {{ counter }} += 1');
    });

    it('should put elements inside a translated sentence', () => {
      const { container } = render(
        <p>{i18n.tRich('Read <b>this</b> now', { b: text => <b>{text}</b> })}</p>,
      );

      expect(container.innerHTML).toBe('<p>Lee <b>esto</b> ahora</p>');
    });

    it('should write a label in lower case inside a sentence', () => {
      expect(i18n.inSentence('Bosque')).toBe('bosque');
    });
  });

  describe('when the editor opens in German', () => {
    beforeEach(async () => {
      i18n = await load('de');
    });

    it('should keep the capital of a noun inside a sentence', () => {
      expect(i18n.inSentence('Wald')).toBe('Wald');
    });
  });

  describe('when the host asks for a language the editor does not have', () => {
    beforeEach(async () => {
      i18n = await load('xx');
    });

    it('should show English', () => {
      expect(i18n.t('Save')).toBe('Save');
    });
  });
});
