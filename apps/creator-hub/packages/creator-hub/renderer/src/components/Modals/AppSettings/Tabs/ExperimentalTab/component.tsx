import { useCallback, useState } from 'react';
import Button from '/@/atoms/Button';
import Text from '/@/atoms/Text';

import { env, misc } from '#preload';
import { Env } from '/shared/types/env';

import { t } from '/@/modules/store/translation/utils';
import { IS_NON_PRODUCTION_BUILD } from '/@/modules/buildMode';
import { ToggleRow } from '../../ToggleRow';
import type { BaseTabProps } from '../../types';

import './styles.css';

/**
 * The environment the app started with, read once: the dcl.dev setting applies only at startup.
 * An `--env` launch argument comes back on every restart, so while one is set a restart changes
 * nothing. In watch mode the Electron process exiting stops the dev server too, so a relaunch
 * finds nothing to load.
 */
const readRunningEnv = () => ({
  runningOnDclOne: env.getEnv() === Env.DCL_ONE,
  envFromArgument: env.isEnvFromArgument(),
  canRelaunch: !import.meta.env.DEV,
});

const ExperimentalTab = ({ settings, updateSettings }: BaseTabProps) => {
  const [{ runningOnDclOne, envFromArgument, canRelaunch }] = useState(readRunningEnv);
  const handleDevAssetCatalogChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, useDevAssetCatalog: checked });
    },
    [settings, updateSettings],
  );
  const handleTerrainChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, experimentalTerrain: checked });
    },
    [settings, updateSettings],
  );

  const handleBlueprintsChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, experimentalBlueprints: checked });
    },
    [settings, updateSettings],
  );

  const handleBlocksChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, experimentalBlocks: checked });
    },
    [settings, updateSettings],
  );

  const handleDclDevPlayChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, useDclDevPlay: checked });
    },
    [settings, updateSettings],
  );

  const handleDclOneEnvChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, useDclOneEnv: checked });
    },
    [settings, updateSettings],
  );

  const handleRestart = useCallback(() => {
    void misc.relaunch();
  }, []);

  const restartPending = !envFromArgument && !!settings.useDclOneEnv !== runningOnDclOne;

  return (
    <div className="FormContainer ExperimentalTab">
      <div className="SettingsToggleField">
        <ToggleRow
          checked={!!settings.useDclOneEnv}
          label={t('modal.app_settings.fields.dcl_one_env.toggle')}
          onChange={handleDclOneEnvChange}
        />
        <Text
          variant="body2"
          className="SettingsHint"
        >
          {t('modal.app_settings.fields.dcl_one_env.help')}
        </Text>
        {envFromArgument && (
          <Text
            variant="body2"
            className="SettingsHint"
          >
            {t('modal.app_settings.fields.dcl_one_env.argument_in_use')}
          </Text>
        )}
        {restartPending && (
          <div className="ExperimentalRestart">
            <Text
              variant="body2"
              className="SettingsHint"
            >
              {t('modal.app_settings.fields.dcl_one_env.restart_pending')}
            </Text>
            {canRelaunch && (
              <Button
                variant="outline"
                size="sm"
                onClick={handleRestart}
              >
                {t('modal.app_settings.fields.dcl_one_env.restart')}
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="SettingsToggleField">
        <ToggleRow
          checked={!!settings.experimentalTerrain}
          label={t('modal.app_settings.fields.experimental_terrain.toggle')}
          onChange={handleTerrainChange}
        />
        <Text
          variant="body2"
          className="SettingsHint"
        >
          {t('modal.app_settings.fields.experimental_terrain.help')}
        </Text>
      </div>
      <div className="SettingsToggleField">
        <ToggleRow
          checked={!!settings.experimentalBlueprints}
          label={t('modal.app_settings.fields.experimental_blueprints.toggle')}
          onChange={handleBlueprintsChange}
        />
        <Text
          variant="body2"
          className="SettingsHint"
        >
          {t('modal.app_settings.fields.experimental_blueprints.help')}
        </Text>
      </div>
      <div className="SettingsToggleField">
        <ToggleRow
          checked={!!settings.experimentalBlocks}
          label={t('modal.app_settings.fields.experimental_blocks.toggle')}
          onChange={handleBlocksChange}
        />
        <Text
          variant="body2"
          className="SettingsHint"
        >
          {t('modal.app_settings.fields.experimental_blocks.help')}
        </Text>
      </div>
      {/* Dev/QA only: shown solely in non-production builds, so unreleased smart items can be tested
          from the dev CDN and scenes on the Explorer that dcl.dev serves. */}
      {IS_NON_PRODUCTION_BUILD && (
        <>
          <div className="SettingsToggleField">
            <ToggleRow
              checked={!!settings.useDevAssetCatalog}
              label={t('modal.app_settings.fields.dev_asset_catalog.toggle')}
              onChange={handleDevAssetCatalogChange}
            />
            <Text
              variant="body2"
              className="SettingsHint"
            >
              {t('modal.app_settings.fields.dev_asset_catalog.help')}
            </Text>
          </div>
          <div className="SettingsToggleField">
            <ToggleRow
              checked={!!settings.useDclDevPlay}
              label={t('modal.app_settings.fields.dcl_dev_play.toggle')}
              onChange={handleDclDevPlayChange}
            />
            <Text
              variant="body2"
              className="SettingsHint"
            >
              {t('modal.app_settings.fields.dcl_dev_play.help')}
            </Text>
          </div>
        </>
      )}
    </div>
  );
};

export default ExperimentalTab;
