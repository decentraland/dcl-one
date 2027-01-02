import { memo } from 'react';
import { act, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { store } from '#store';
import { actions } from '/@/modules/store/workspace';
import { t } from '/@/modules/store/translation/utils';
import type { Locale } from '/shared/types/translation';

import { RemountOnLocaleChange, TranslationProvider } from '.';

const Title = memo(() => <h1>{t('modal.app_settings.title')}</h1>);

function save(language: Locale) {
  const { settings } = store.getState().workspace;
  act(() => {
    store.dispatch(actions.updateSettings.fulfilled(undefined, '', { ...settings, language }));
  });
}

describe('when the language changes', () => {
  beforeEach(() => {
    render(
      <Provider store={store}>
        <TranslationProvider>
          <RemountOnLocaleChange>
            <Title />
          </RemountOnLocaleChange>
        </TranslationProvider>
      </Provider>,
    );
    save('es');
  });

  afterEach(() => save('en'));

  it('should translate a memoized component that is already on screen', () => {
    expect(screen.getByRole('heading').textContent).toBe('Configuración');
  });

  it('should set the language of the document', () => {
    expect(document.documentElement.lang).toBe('es');
  });
});
