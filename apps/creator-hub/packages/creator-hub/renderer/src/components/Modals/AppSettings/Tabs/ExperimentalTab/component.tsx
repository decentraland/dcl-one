import { useCallback } from 'react';
import Button from '/@/atoms/Button';
import Text from '/@/atoms/Text';

import { env, misc } from '#preload';
import { Env } from '/shared/types/env';

import { t } from '/@/modules/store/translation/utils';
import { IS_NON_PRODUCTION_BUILD } from '/@/modules/buildMode';
import { ToggleRow } from '../../ToggleRow';
import type { BaseTabProps } from '../../types';

import './styles.css';

// The environment the app started with: the dcl.dev setting is read only at startup.
const runningOnDclOne = env.getEnv() === Env.DCL_ONE;

const ExperimentalTab = ({ settings, updateSettings }: BaseTabProps) => {
  const handleDevAssetCatalogChange = useCallback(
    (checked: boolean) => {
      updateSettings({ ...settings, useDevAssetCatalog: checked });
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

  const restartPending = !!settings.useDclOneEnv !== runningOnDclOne;

  return (
    <div className="FormContainer ExperimentalTab">
      <div className="ExperimentalField">
        <ToggleRow
          checked={!!settings.useDclOneEnv}
          label={t('modal.app_settings.fields.dcl_one_env.toggle')}
          onChange={handleDclOneEnvChange}
        />
        <Text
          variant="body2"
          tone="secondary"
          className="ExperimentalHint"
        >
          {t('modal.app_settings.fields.dcl_one_env.help')}
        </Text>
        {restartPending && (
          <div className="ExperimentalHint ExperimentalRestart">
            <Text
              variant="body2"
              tone="secondary"
            >
              {t('modal.app_settings.fields.dcl_one_env.restart_pending')}
            </Text>
            <Button
              variant="outline"
              size="sm"
              onClick={handleRestart}
            >
              {t('modal.app_settings.fields.dcl_one_env.restart')}
            </Button>
          </div>
        )}
      </div>
      {/* Dev/QA only: shown solely in non-production builds so unreleased smart items can be tested
          from the dev CDN. */}
      {IS_NON_PRODUCTION_BUILD && (
        <div className="ExperimentalField">
          <ToggleRow
            checked={!!settings.useDevAssetCatalog}
            label={t('modal.app_settings.fields.dev_asset_catalog.toggle')}
            onChange={handleDevAssetCatalogChange}
          />
          <Text
            variant="body2"
            tone="secondary"
            className="ExperimentalHint"
          >
            {t('modal.app_settings.fields.dev_asset_catalog.help')}
          </Text>
        </div>
      )}
    </div>
  );
};

export default ExperimentalTab;
