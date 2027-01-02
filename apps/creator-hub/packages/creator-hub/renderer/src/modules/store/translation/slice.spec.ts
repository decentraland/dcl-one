import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '/shared/types/settings';
import type { Workspace } from '/shared/types/workspace';

// happy-dom ignores history.replaceState.
function setSearch(search: string) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
    `http://localhost:3000/${search}`,
  );
}

/** Loads the store the way a window opened with `search` does. */
async function boot(search = '') {
  setSearch(search);
  vi.resetModules();
  const { createTestStore } = await import('../../../../tests/utils/testStore');
  const { actions } = await import('../workspace');
  const { t } = await import('./utils');
  const store = createTestStore();
  const settings = (language?: string) =>
    ({ ...store.getState().workspace.settings, language }) as AppSettings;
  return {
    language: () => [store.getState().translation.locale, t('modal.app_settings.title')],
    load: (language?: string) =>
      store.dispatch(
        actions.getWorkspace.fulfilled(
          { ...store.getState().workspace, settings: settings(language) } as Workspace,
          '',
        ),
      ),
    save: (language?: string) =>
      store.dispatch(actions.updateSettings.fulfilled(undefined, '', settings(language))),
  };
}

describe('the language of the app', () => {
  let app: Awaited<ReturnType<typeof boot>>;

  afterEach(() => setSearch(''));

  describe('when the window URL names a language', () => {
    it('should start in it', async () => {
      app = await boot('?locale=es');

      expect(app.language()).toEqual(['es', 'Configuración']);
    });
  });

  describe('when the window URL names no language of the app', () => {
    it.each(['', '?locale=xx', '?locale=toString'])(
      'should start in English (%s)',
      async search => {
        app = await boot(search);

        expect(app.language()).toEqual(['en', 'Settings']);
      },
    );
  });

  describe('when the settings change', () => {
    beforeEach(async () => {
      app = await boot();
    });

    it('should follow the stored language once the settings load', () => {
      app.load('es');

      expect(app.language()).toEqual(['es', 'Configuración']);
    });

    it('should switch each time another language is saved, and back', () => {
      app.save('es');
      expect(app.language()).toEqual(['es', 'Configuración']);

      app.save('en');
      expect(app.language()).toEqual(['en', 'Settings']);
    });

    it('should read a missing or unknown stored language as English', () => {
      app.save('es');
      app.load('xx');
      expect(app.language()).toEqual(['en', 'Settings']);

      app.save('es');
      app.load();
      expect(app.language()).toEqual(['en', 'Settings']);
    });
  });
});
