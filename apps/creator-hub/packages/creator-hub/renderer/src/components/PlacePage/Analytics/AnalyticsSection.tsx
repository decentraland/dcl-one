import { useMemo, useState } from 'react';
import Alert from '/@/atoms/Alert';
import { SelectOption } from '/@/atoms/Select';
import { Tab, Tabs } from '/@/atoms/Tabs';
import Text from '/@/atoms/Text';

import { MetricsWindow } from '/shared/types/place-analytics';

import { useDispatch, useSelector } from '#store';
import {
  hasNoData,
  toEngagement,
  toOverview,
  toRetention,
  toVisits,
} from '/@/lib/placeAnalytics.adapter';
import type { Place } from '/@/lib/places';
import { actions as placesActions, selectors } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { ToolbarSelect } from '../../ToolbarSelect';
import { formatExportDate } from '../../PlacesPage/format';
import { Loader } from '../../Loader';
import tabStyles from '../../DetailTabs/DetailTabs.module.css';
import { Section } from '../sections/Section';
import { EngagementTab } from './EngagementTab';
import { OverviewTab } from './OverviewTab';
import { RetentionTab } from './RetentionTab';
import { VisitsTab } from './VisitsTab';

import styles from './AnalyticsSection.module.css';

const WINDOW_OPTIONS: Array<{ label: string; value: MetricsWindow }> = [
  { label: t('analytics.detail.window.last_30_days'), value: MetricsWindow.LAST_30_DAYS },
  { label: t('analytics.detail.window.last_60_days'), value: MetricsWindow.LAST_60_DAYS },
];

const WINDOW_LABEL_ID = 'analytics-window-label';

const TABS = [
  { value: 'overview', label: t('analytics.detail.tabs.overview') },
  { value: 'retention', label: t('analytics.detail.tabs.retention') },
  { value: 'visits', label: t('analytics.detail.tabs.visits') },
  { value: 'engagement', label: t('analytics.detail.tabs.engagement') },
];

type TabValue = 'overview' | 'retention' | 'visits' | 'engagement';

/** The place's analytics from the daily export: the four tabs the Analytics page had. */
export function AnalyticsSection({ place }: { place: Place }) {
  const dispatch = useDispatch();
  const { window: metricsWindow, exportedAt, metrics: part } = useSelector(state => state.places);
  const metrics = useSelector(state => selectors.getPlaceMetrics(state, place.key));
  const [tab, setTab] = useState<TabValue>('overview');

  const projections = useMemo(
    () =>
      metrics
        ? {
            overview: toOverview(metrics, metricsWindow),
            retention: toRetention(metrics, metricsWindow, exportedAt),
            visits: toVisits(metrics, metricsWindow),
            engagement: toEngagement(metrics, metricsWindow),
            isEmpty: hasNoData(metrics),
          }
        : null,
    [metrics, metricsWindow, exportedAt],
  );

  return (
    <Section
      title={t('place.analytics.title')}
      description={
        exportedAt
          ? t('analytics.exported_at', { date: formatExportDate(exportedAt) })
          : t('place.analytics.description')
      }
    >
      <div>
        {part.status === 'idle' || part.status === 'loading' ? (
          <Loader size={40} />
        ) : part.status === 'failed' ? (
          <Alert severity="error">{t('place.failed', { reason: part.error ?? '' })}</Alert>
        ) : (
          <div className={styles.metrics}>
            <div className={styles.tabsBar}>
              <Tabs
                className={`${tabStyles.bar} ${styles.tabs}`}
                value={tab}
                onChange={value => setTab(value as TabValue)}
              >
                {TABS.map(option => (
                  <Tab
                    className={tabStyles.tab}
                    key={option.value}
                    value={option.value}
                    label={option.label}
                  />
                ))}
              </Tabs>
              <div className={styles.dateRange}>
                <Text
                  variant="body1"
                  className={styles.dateRangeLabel}
                  id={WINDOW_LABEL_ID}
                >
                  {t('analytics.detail.window.title')}
                </Text>
                <ToolbarSelect
                  aria-labelledby={WINDOW_LABEL_ID}
                  value={metricsWindow}
                  onChange={(value: MetricsWindow) => dispatch(placesActions.setWindow(value))}
                >
                  {WINDOW_OPTIONS.map(option => (
                    <SelectOption
                      key={option.value}
                      value={option.value}
                    >
                      {option.label}
                    </SelectOption>
                  ))}
                </ToolbarSelect>
              </div>
            </div>
            {/* An empty bag means "no rows in today's export" or "this wallet may not read it":
                deliberately indistinguishable, and never an error. */}
            {!projections || projections.isEmpty ? (
              <div className={styles.empty}>
                <Text variant="h5">{t('analytics.no_data_yet')}</Text>
                <Text variant="body1">{t('analytics.no_data_yet_description')}</Text>
              </div>
            ) : (
              <>
                {tab === 'overview' && <OverviewTab overview={projections.overview} />}
                {tab === 'retention' && (
                  <RetentionTab
                    retention={projections.retention}
                    window={metricsWindow}
                  />
                )}
                {tab === 'visits' && <VisitsTab visits={projections.visits} />}
                {tab === 'engagement' && <EngagementTab engagement={projections.engagement} />}
              </>
            )}
          </div>
        )}
      </div>
    </Section>
  );
}
