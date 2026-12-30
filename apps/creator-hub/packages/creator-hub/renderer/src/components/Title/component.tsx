import { cx } from '/@/lib/cx';
import IconButton from '/@/atoms/IconButton';
import Text from '/@/atoms/Text';
import { ArrowBackIosNewRoundedIcon } from '/@/atoms/icons-material';

import { t } from '/@/modules/store/translation/utils';

import type { Props } from './types';
import styles from './component.module.css';

export function Title({ id, value, level = 'page', actions, onBack }: Props) {
  return (
    <div
      className={cx('Title', styles.root)}
      data-level={level}
    >
      {onBack && (
        <IconButton
          className={styles.back}
          tone="primary"
          aria-label={t('title.back')}
          onClick={onBack}
        >
          <ArrowBackIosNewRoundedIcon fontSize="inherit" />
        </IconButton>
      )}
      <Text
        id={id}
        className={styles.heading}
        variant="h5"
        as={level === 'section' ? 'h2' : 'h1'}
      >
        {value}
      </Text>
      {actions && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
