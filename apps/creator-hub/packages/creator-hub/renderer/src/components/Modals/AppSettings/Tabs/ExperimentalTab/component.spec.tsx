import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { misc } from '#preload';

import type { AppSettings } from '/shared/types/settings';

import { TestProviders } from '../../../../../../tests/utils/TestProviders';
import ExperimentalTab from './component';

vi.mock('/@/modules/store/translation/utils', async importOriginal => ({
  ...((await importOriginal()) as object),
  t: (id: string) => id,
}));

// The global #preload mock leaves `env.getEnv` returning nothing, so the app reads as running
// against production in every case below.
function renderTab(settings: Partial<AppSettings>) {
  const updateSettings = vi.fn();
  render(
    <TestProviders>
      <ExperimentalTab
        settings={settings as AppSettings}
        updateSettings={updateSettings}
      />
    </TestProviders>,
  );
  return { updateSettings };
}

const RESTART = 'modal.app_settings.fields.dcl_one_env.restart';

describe('ExperimentalTab dcl.dev setting', () => {
  describe('when the creator turns it on', () => {
    it('should save the setting', () => {
      const { updateSettings } = renderTab({ scenesPath: '/scenes' });

      fireEvent.click(
        screen.getByRole('switch', { name: 'modal.app_settings.fields.dcl_one_env.toggle' }),
      );

      expect(updateSettings).toHaveBeenCalledWith({ scenesPath: '/scenes', useDclOneEnv: true });
    });
  });

  describe('when the saved setting differs from the environment the app runs', () => {
    it('should offer a restart that relaunches the app', () => {
      renderTab({ useDclOneEnv: true });

      fireEvent.click(screen.getByRole('button', { name: RESTART }));

      expect(misc.relaunch).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the saved setting matches the environment the app runs', () => {
    it('should not offer a restart', () => {
      renderTab({ useDclOneEnv: false });

      expect(screen.queryByRole('button', { name: RESTART })).toBeNull();
    });
  });
});
