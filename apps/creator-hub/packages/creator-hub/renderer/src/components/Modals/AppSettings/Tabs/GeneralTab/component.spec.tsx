import { fireEvent, render, screen, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '/shared/types/settings';
import { LANGUAGES } from '/shared/types/translation';

import { createTestStore } from '../../../../../../tests/utils/testStore';
import GeneralTab from './component';

function renderTab(settings: Partial<AppSettings>) {
  const updateSettings = vi.fn<(settings: AppSettings) => void>();
  render(
    <Provider store={createTestStore()}>
      <GeneralTab
        settings={settings as AppSettings}
        updateSettings={updateSettings}
      />
    </Provider>,
  );
  return { updateSettings, select: screen.getByRole('combobox', { name: 'Language' }) };
}

describe('GeneralTab', () => {
  describe('when no language was picked yet', () => {
    it('should show English', () => {
      expect(renderTab({}).select.textContent).toBe('English');
    });
  });

  describe('when another language is picked', () => {
    it('should save it and keep the other settings', () => {
      const { updateSettings, select } = renderTab({ aiAssistant: true });

      fireEvent.click(select);
      const options = within(screen.getByRole('listbox')).getAllByRole('option');
      expect(options.map(option => option.textContent)).toEqual(
        Object.values(LANGUAGES).map(language => language.name),
      );
      fireEvent.click(screen.getByRole('option', { name: 'Español' }));

      expect(updateSettings).toHaveBeenCalledWith({ aiAssistant: true, language: 'es' });
    });
  });
});
