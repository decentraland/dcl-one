import Text from '/@/atoms/Text';

import { InfoOutlinedIcon, WarningAmberIcon } from '/@/atoms/icons-material';

import { t } from '/@/modules/store/translation/utils';

import './styles.css';

const CONSEQUENCES = ['engagement', 'analytics'] as const;

type Props = (
  | { kind: 'land' }
  | {
      kind: 'world-merge';
      overlap: number;
    }
  | { kind: 'world-replace' }
) & {
  storage?: boolean;
};

const KEY = 'modal.publish_project.place_continuity';

function description(props: Props) {
  switch (props.kind) {
    case 'land':
      return t(`${KEY}.land_description`);
    case 'world-merge':
      return t(`${KEY}.world_merge_description`, { overlap: props.overlap });
    case 'world-replace':
      return t(`${KEY}.world_replace_description`);
  }
}

const TIP = {
  land: `${KEY}.tip`,
  'world-merge': `${KEY}.world_tip`,
  'world-replace': `${KEY}.world_replace_tip`,
} as const satisfies Record<Props['kind'], string>;

export function PlaceContinuityWarning(props: Props) {
  return (
    <div
      className="PlaceContinuityWarning"
      role="alert"
      data-testid="place-continuity-warning"
    >
      <div className="PlaceContinuityWarning-icon">
        <WarningAmberIcon fontSize="inherit" />
      </div>
      <div className="PlaceContinuityWarning-body">
        <Text
          variant="h6"
          className="PlaceContinuityWarning-title"
        >
          {t('modal.publish_project.place_continuity.title')}
        </Text>
        <Text
          variant="body2"
          className="PlaceContinuityWarning-description"
        >
          {description(props)}
        </Text>
        <Text
          variant="overline"
          className="PlaceContinuityWarning-subtitle"
        >
          {t('modal.publish_project.place_continuity.consequences_title')}
        </Text>
        <ul className="PlaceContinuityWarning-list">
          {(props.storage ? [...CONSEQUENCES, 'storage' as const] : CONSEQUENCES).map(key => (
            <li key={key}>
              <Text variant="body2">
                {t(`modal.publish_project.place_continuity.consequences.${key}`)}
              </Text>
            </li>
          ))}
        </ul>
        <div className="PlaceContinuityWarning-tip">
          <InfoOutlinedIcon fontSize="inherit" />
          <Text variant="body2">{t(TIP[props.kind])}</Text>
        </div>
      </div>
    </div>
  );
}
