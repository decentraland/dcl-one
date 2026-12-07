import { useCallback } from 'react';
import Text from '/@/atoms/Text';

import { t } from '/@/modules/store/translation/utils';
import { IS_NON_PRODUCTION_BUILD } from '/@/modules/buildMode';
import { ToggleRow } from '../../ToggleRow';
import type { BaseTabProps } from '../../types';

import './styles.css';

const ExperimentalTab = ({ settings, updateSettings }: BaseTabProps) => {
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

  return (
    <div className="FormContainer ExperimentalTab">
      {/* Dev/QA only: shown solely in non-production builds so unreleased smart items can be tested
          from the dev CDN. A production release never shows this tab. */}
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
      {IS_NON_PRODUCTION_BUILD && (
        <div className="ExperimentalField">
          <ToggleRow
            checked={!!settings.experimentalTerrain}
            label={t('modal.app_settings.fields.experimental_terrain.toggle')}
            onChange={handleTerrainChange}
          />
          <Text
            variant="body2"
            tone="secondary"
            className="ExperimentalHint"
          >
            {t('modal.app_settings.fields.experimental_terrain.help')}
          </Text>
        </div>
      )}
    </div>
  );
};

export default ExperimentalTab;
