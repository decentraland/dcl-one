import Alert from '/@/atoms/Alert';

import { useSelector } from '#store';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import type { Place } from '/@/lib/places';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import { selectors } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { formatCount, placeWhere } from '../../PlacesPage/format';
import { LiveCount, Trend } from '../../PlacesPage/parts';
import { StatsRow } from '../Analytics/StatsRow';
import { Card, Section } from './Section';
import styles from './sections.module.css';

export function OverviewSection({ place }: { place: Place }) {
  const { isEnabled } = useFeatureFlags();
  const analytics = isEnabled(FeatureFlag.ANALYTICS);
  const row = useSelector(state =>
    selectors.getRows(state).find(candidate => candidate.place.key === place.key),
  );
  return (
    <Section
      title={t('place.overview.title')}
      description={placeWhere(place)}
    >
      <Card>
        <StatsRow
          stats={[
            ...(analytics
              ? [
                  {
                    label: t('places.columns.visitors'),
                    tooltip: t('places.totals.visitors_tip'),
                    value: (
                      <>
                        {formatCount(row?.visitors)}
                        <Trend trend={row?.trend ?? null} />
                      </>
                    ),
                  },
                ]
              : []),
            {
              label: t('places.columns.now'),
              tooltip: t('places.totals.live_tip'),
              value: <LiveCount live={row?.live ?? null} />,
            },
          ]}
        />
      </Card>
      <Card title={t('place.overview.scene')}>
        <dl className={styles.details}>
          <dt>{t('place.overview.where')}</dt>
          <dd>{placeWhere(place)}</dd>
          <dt>{t('place.overview.parcels')}</dt>
          <dd>{place.parcels.length}</dd>
          {place.publishedAt && (
            <>
              <dt>{t('place.overview.published')}</dt>
              <dd>
                {new Date(place.publishedAt).toLocaleDateString('en-US', { dateStyle: 'medium' })}
              </dd>
            </>
          )}
          <dt>{t('place.overview.server')}</dt>
          <dd>
            {place.multiplayer ? t('place.overview.server_on') : t('place.overview.server_off')}
          </dd>
        </dl>
      </Card>
      <Alert severity="info">{t('place.overview.on_demand')}</Alert>
    </Section>
  );
}
