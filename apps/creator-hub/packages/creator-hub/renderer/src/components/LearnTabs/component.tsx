import { t } from '/@/modules/store/translation/utils';

import { DocumentationIcon, VideosIcon } from '../Icons';

import styles from './component.module.css';

export enum LearnTab {
  VIDEOS = 'videos',
  DOCS = 'docs',
}

const TABS = [
  { value: LearnTab.VIDEOS, label: 'home.rows.learn.videos', Icon: VideosIcon },
  { value: LearnTab.DOCS, label: 'home.rows.learn.documentation', Icon: DocumentationIcon },
] as const;

type Props = { value: LearnTab; onChange: (tab: LearnTab) => void };

/** The pills that switch the learning resources between videos and documentation. */
export function LearnTabs({ value, onChange }: Props) {
  return (
    <div className={styles.tabs}>
      {TABS.map(({ value: tab, label, Icon }) => (
        <button
          key={tab}
          type="button"
          className={styles.tab}
          aria-pressed={tab === value}
          data-testid={`learn-tab-${tab}`}
          onClick={() => onChange(tab)}
        >
          <Icon />
          {t(label)}
        </button>
      ))}
    </div>
  );
}
