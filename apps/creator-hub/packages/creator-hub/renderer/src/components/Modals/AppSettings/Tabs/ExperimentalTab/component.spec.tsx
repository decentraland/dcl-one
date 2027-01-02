import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env, misc } from '#preload';

import type { AppSettings } from '/shared/types/settings';

import { TestProviders } from '../../../../../../tests/utils/TestProviders';
import ExperimentalTab from './component';

vi.mock('/@/modules/store/translation/utils', async importOriginal => ({
  ...((await importOriginal()) as object),
  t: (id: string) => id,
}));

const buildMode = vi.hoisted(() => ({ IS_NON_PRODUCTION_BUILD: true }));
vi.mock('/@/modules/buildMode', () => buildMode);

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
const RESTART_NOTE = 'modal.app_settings.fields.dcl_one_env.restart_note';
const RESTART_PENDING = 'modal.app_settings.fields.dcl_one_env.restart_pending';
const ARGUMENT_IN_USE = 'modal.app_settings.fields.dcl_one_env.argument_in_use';

describe('ExperimentalTab dcl.dev setting', () => {
  beforeEach(() => {
    vi.mocked(env.isEnvFromArgument).mockReturnValue(false);
    vi.stubEnv('DEV', false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('when the creator turns it on', () => {
    it('should save the setting', () => {
      const { updateSettings } = renderTab({ scenesPath: '/scenes' });

      fireEvent.click(
        screen.getByRole('switch', { name: 'modal.app_settings.fields.dcl_one_env.toggle' }),
      );

      expect(updateSettings).toHaveBeenCalledWith({ scenesPath: '/scenes', useDclOneEnv: true });
    });
  });

  describe('when the build is a production release', () => {
    afterEach(() => {
      buildMode.IS_NON_PRODUCTION_BUILD = true;
    });

    it('should show neither the setting nor its restart, even when it was saved as on', () => {
      buildMode.IS_NON_PRODUCTION_BUILD = false;
      renderTab({ useDclOneEnv: true });

      expect(
        screen.queryByRole('switch', { name: 'modal.app_settings.fields.dcl_one_env.toggle' }),
      ).toBeNull();
      expect(screen.queryByText(RESTART_PENDING)).toBeNull();
    });
  });

  describe('when the saved setting differs from the environment the app runs', () => {
    it('should warn that the change is not applied yet and relaunch the app on request', () => {
      renderTab({ useDclOneEnv: true });

      expect(screen.getByRole('alert').textContent).toContain(RESTART_PENDING);

      fireEvent.click(screen.getByRole('button', { name: RESTART }));

      expect(misc.relaunch).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the saved setting matches the environment the app runs', () => {
    it('should say a change needs a restart, without offering one yet', () => {
      renderTab({ useDclOneEnv: false });

      expect(screen.getByRole('note').textContent).toBe(RESTART_NOTE);
      expect(screen.queryByText(RESTART_PENDING)).toBeNull();
      expect(screen.queryByRole('button', { name: RESTART })).toBeNull();
    });
  });

  describe('when an --env launch argument picked the environment', () => {
    beforeEach(() => {
      vi.mocked(env.isEnvFromArgument).mockReturnValue(true);
      renderTab({ useDclOneEnv: true });
    });

    it('should not offer a restart, which would bring the argument back', () => {
      expect(screen.queryByText(RESTART_PENDING)).toBeNull();
    });

    it('should say the argument sets the environment', () => {
      expect(screen.getByText(ARGUMENT_IN_USE)).toBeTruthy();
    });
  });

  describe('when the app runs in watch mode', () => {
    it('should ask for a restart without a button, since a relaunch would find no dev server', () => {
      vi.stubEnv('DEV', true);
      renderTab({ useDclOneEnv: true });

      expect(screen.getByText(RESTART_PENDING)).toBeTruthy();
      expect(screen.queryByRole('button', { name: RESTART })).toBeNull();
    });
  });
});

describe('ExperimentalTab dcl.dev/play setting', () => {
  const PLAY_TOGGLE = { name: 'modal.app_settings.fields.dcl_dev_play.toggle' };

  afterEach(() => {
    buildMode.IS_NON_PRODUCTION_BUILD = true;
  });

  describe('when the build is not a production release', () => {
    it('should save the setting when it is turned on', () => {
      const { updateSettings } = renderTab({ scenesPath: '/scenes' });

      fireEvent.click(screen.getByRole('switch', PLAY_TOGGLE));

      expect(updateSettings).toHaveBeenCalledWith({ scenesPath: '/scenes', useDclDevPlay: true });
    });
  });

  describe('when the build is a production release', () => {
    it('should not show the setting, even when it was saved as on', () => {
      buildMode.IS_NON_PRODUCTION_BUILD = false;
      renderTab({ useDclDevPlay: true });

      expect(screen.queryByRole('switch', PLAY_TOGGLE)).toBeNull();
    });
  });
});

describe.each([
  { tool: 'terrain tool', key: 'experimental_terrain', setting: 'experimentalTerrain' },
  { tool: 'levels', key: 'experimental_levels', setting: 'experimentalLevels' },
  { tool: 'Blocks tool', key: 'experimental_blocks', setting: 'experimentalBlocks' },
])('ExperimentalTab $tool setting', ({ key, setting }) => {
  afterEach(() => {
    buildMode.IS_NON_PRODUCTION_BUILD = true;
  });

  describe('when the build is a production release', () => {
    it('should show the setting off by default and save it when it is turned on', () => {
      buildMode.IS_NON_PRODUCTION_BUILD = false;
      const { updateSettings } = renderTab({ scenesPath: '/scenes' });
      const toggle = screen.getByRole('switch', {
        name: `modal.app_settings.fields.${key}.toggle`,
      });

      expect(toggle.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(toggle);

      expect(updateSettings).toHaveBeenCalledWith({ scenesPath: '/scenes', [setting]: true });
    });
  });
});
