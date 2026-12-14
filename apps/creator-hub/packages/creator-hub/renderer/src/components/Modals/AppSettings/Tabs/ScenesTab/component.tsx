import { useCallback, useId } from 'react';
import { WarningAmberIcon } from '/@/atoms/icons-material';
import Button from '/@/atoms/Button';
import IconButton from '/@/atoms/IconButton';
import Radio, { RadioGroup } from '/@/atoms/Radio';
import Text from '/@/atoms/Text';
import TextField from '/@/atoms/TextField';

import { DEPENDENCY_UPDATE_STRATEGY } from '/shared/types/settings';
import { t } from '/@/modules/store/translation/utils';
import type { ScenesTabProps } from '../../types';
import { FolderOpenedIcon } from './FolderOpenedIcon';

import './styles.css';

const ScenesTab: React.FC<ScenesTabProps> = ({
  settings,
  updateSettings,
  error,
  isCustomScenesPath,
  onOpenFolder,
  onResetScenesFolder,
  onValidateScenesPath,
}) => {
  const errorId = useId();

  const handleChangeSceneFolder = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const newSettings = { ...settings, scenesPath: event.target.value };
      updateSettings(newSettings);
      onValidateScenesPath(newSettings.scenesPath);
    },
    [settings, updateSettings, onValidateScenesPath],
  );

  const handleChangeUpdateDependenciesStrategy = useCallback(
    (value: string) => {
      const newSettings = {
        ...settings,
        dependencyUpdateStrategy: value as DEPENDENCY_UPDATE_STRATEGY,
      };
      updateSettings(newSettings);
    },
    [settings, updateSettings],
  );

  return (
    <div className="FormContainer">
      <div className="FormGroup ScenesFolderFormControl">
        <Text
          variant="body1"
          id="scenes-folder-label"
          className="SettingsSectionTitle"
        >
          {t('modal.app_settings.fields.scenes_folder.label')}
        </Text>
        <div className="ScenesFolderInput">
          <TextField
            tone="neutral"
            className="ScenesFolderField"
            aria-labelledby="scenes-folder-label"
            aria-describedby={error ? errorId : undefined}
            value={settings.scenesPath}
            onChange={handleChangeSceneFolder}
            error={!!error}
            fullWidth
            endAdornment={
              <span className="ScenesFolderInputAdornment">
                {isCustomScenesPath && (
                  <Button
                    variant="text"
                    tone="neutral"
                    size="sm"
                    onClick={onResetScenesFolder}
                    className="ResetScenesFolderButton"
                  >
                    {t('modal.app_settings.fields.scenes_folder.reset_button')}
                  </Button>
                )}
                <IconButton
                  className="ScenesFolderButton"
                  onClick={onOpenFolder}
                  aria-label={t('modal.app_settings.fields.scenes_folder.change_button')}
                >
                  <FolderOpenedIcon />
                </IconButton>
              </span>
            }
          />
          {error && (
            <p
              id={errorId}
              className="ScenesFolderError"
            >
              <WarningAmberIcon />
              <span>{error}</span>
            </p>
          )}
        </div>
      </div>
      <div className="FormGroup DependencyUpdateFormGroup">
        <Text
          variant="body1"
          id="scene-dependencies-label"
          className="SettingsSectionTitle"
        >
          {t('modal.app_settings.fields.scene_editor_dependencies.label')}
        </Text>
        <RadioGroup
          className="SettingsRadioGroup"
          aria-labelledby="scene-dependencies-label"
          value={settings.dependencyUpdateStrategy}
          onChange={handleChangeUpdateDependenciesStrategy}
        >
          <Radio
            className="SettingsRadio"
            value={DEPENDENCY_UPDATE_STRATEGY.AUTO_UPDATE}
          >
            {t('modal.app_settings.fields.scene_editor_dependencies.options.auto_update')}
          </Radio>
          <Radio
            className="SettingsRadio"
            value={DEPENDENCY_UPDATE_STRATEGY.NOTIFY}
          >
            {t('modal.app_settings.fields.scene_editor_dependencies.options.notify')}
          </Radio>
          <Radio
            className="SettingsRadio"
            value={DEPENDENCY_UPDATE_STRATEGY.DO_NOTHING}
          >
            {t('modal.app_settings.fields.scene_editor_dependencies.options.do_nothing')}
          </Radio>
        </RadioGroup>
      </div>
    </div>
  );
};

export default ScenesTab;
