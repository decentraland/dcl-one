import { useCallback, useId } from 'react';
import Select, { SelectOption } from '/@/atoms/Select';
import Text from '/@/atoms/Text';
import { CheckIcon, KeyboardArrowDownIcon } from '/@/atoms/icons-material';

import { LANGUAGES, LOCALES, toLocale, type Locale } from '/shared/types/translation';
import { useSelector } from '#store';
import { selectors } from '/@/modules/store/translation';
import { t } from '/@/modules/store/translation/utils';
import type { BaseTabProps } from '../../types';

const GeneralTab: React.FC<BaseTabProps> = ({ settings, updateSettings }) => {
  const labelId = useId();
  const helpId = useId();
  // The stored settings may still be loading; the app is already in their language.
  const current = useSelector(selectors.getLocale);
  const language = toLocale(settings.language ?? current);

  const handleLanguageChange = useCallback(
    (value: Locale) => updateSettings({ ...settings, language: value }),
    [settings, updateSettings],
  );

  return (
    <div className="FormContainer">
      <div className="FormGroup">
        <Text
          variant="body1"
          id={labelId}
          className="SettingsSectionTitle"
        >
          {t('modal.app_settings.fields.language.label')}
        </Text>
        <Select
          fullWidth
          className="SettingsSelect"
          menuClassName="SettingsSelectMenu"
          aria-labelledby={labelId}
          aria-describedby={helpId}
          icon={<KeyboardArrowDownIcon />}
          value={language}
          renderValue={value => LANGUAGES[value].name}
          onChange={handleLanguageChange}
        >
          {LOCALES.map(locale => (
            <SelectOption
              key={locale}
              value={locale}
              label={LANGUAGES[locale].name}
              className="SettingsSelectOption"
            >
              <span
                className="SettingsSelectOptionCheck"
                aria-hidden="true"
              >
                {locale === language && <CheckIcon />}
              </span>
              <span
                className="SettingsSelectOptionLabel"
                lang={locale}
              >
                {LANGUAGES[locale].name}
              </span>
            </SelectOption>
          ))}
        </Select>
        <Text
          variant="body2"
          id={helpId}
          className="SettingsHint"
        >
          {t('modal.app_settings.fields.language.help')}
        </Text>
      </div>
    </div>
  );
};

export default GeneralTab;
