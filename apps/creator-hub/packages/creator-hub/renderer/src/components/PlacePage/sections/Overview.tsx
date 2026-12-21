import { useCallback } from 'react';
import { Link } from 'react-router';
import Alert from '/@/atoms/Alert';
import Button from '/@/atoms/Button';

import { analytics as tracking, misc } from '#preload';
import { useSelector } from '#store';
import { useSnackbar } from '/@/hooks/useSnackbar';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import { placePath, type Place } from '/@/lib/places';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import { selectors } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';
import { CREATE_EVENT_URL, getSceneJumpInDeeplink, getSceneJumpInUrl } from '/@/modules/utils';

import { formatCount, needLabel, placeWhere } from '../../PlacesPage/format';
import { FundStatus, LiveCount, Trend } from '../../PlacesPage/parts';
import { StatsRow } from '../Analytics/StatsRow';
import { Card, Section } from './Section';
import styles from './sections.module.css';

export function OverviewSection({ place }: { place: Place }) {
  const { isEnabled } = useFeatureFlags();
  const analytics = isEnabled(FeatureFlag.ANALYTICS);
  const row = useSelector(state =>
    selectors.getRows(state).find(candidate => candidate.place.key === place.key),
  );
  const { pushGeneric } = useSnackbar();
  const location = place.world ? { world: place.world, ...place.base } : place.base;

  const jumpIn = useCallback(() => {
    void misc.openExternal(getSceneJumpInDeeplink(location));
    void tracking.track('Analytics Jump In', { place_id: place.placeId ?? place.key });
  }, [location, place.placeId, place.key]);

  const copyUrl = useCallback(() => {
    void misc.copyToClipboard(getSceneJumpInUrl(location));
    pushGeneric('success', t('snackbar.generic.url_copied'));
  }, [location, pushGeneric]);

  return (
    <Section
      title={t('place.overview.title')}
      description={placeWhere(place)}
    >
      {row?.needs.map(need => (
        <Alert
          key={need}
          severity="warning"
        >
          {needLabel(need)}{' '}
          <Link to={placePath(place, 'earnings')}>{t('place.overview.see_earnings')}</Link>
        </Alert>
      ))}
      <div className={styles.actions}>
        <Button onClick={jumpIn}>{t('analytics.detail.actions.jump_in')}</Button>
        <Button
          variant="outline"
          tone="neutral"
          onClick={copyUrl}
        >
          {t('analytics.detail.actions.copy_url')}
        </Button>
        {CREATE_EVENT_URL && (
          <Button
            variant="outline"
            tone="neutral"
            onClick={() => void misc.openExternal(CREATE_EVENT_URL)}
          >
            {t('analytics.detail.actions.create_event')}
          </Button>
        )}
      </div>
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
            {
              label: t('places.columns.fund'),
              tooltip: t('places.totals.fund_tip'),
              value: <FundStatus fund={row?.fund ?? null} />,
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
