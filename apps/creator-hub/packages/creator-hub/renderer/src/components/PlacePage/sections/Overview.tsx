import { useCallback } from 'react';
import { Link } from 'react-router';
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

import {
  formatCount,
  fundLabel,
  needLabel,
  placeWhere,
  roleLabel,
  trendLabel,
} from '../../PlacesPage/format';
import { Card, Notice, Section } from './Section';
import styles from './sections.module.css';

export function OverviewSection({ place }: { place: Place }) {
  const { isEnabled } = useFeatureFlags();
  const analytics = isEnabled(FeatureFlag.ANALYTICS);
  const row = useSelector(state =>
    selectors.getRows(state).find(candidate => candidate.place.key === place.key),
  );
  const fund = fundLabel(row?.fund ?? null);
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
        <Notice
          key={need}
          tone="warning"
        >
          {needLabel(need)}{' '}
          <Link to={placePath(place, 'earnings')}>{t('place.overview.see_earnings')}</Link>
        </Notice>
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
      <dl className={styles.stats}>
        {analytics && (
          <div>
            <dt>{t('places.columns.visitors')}</dt>
            <dd>
              {formatCount(row?.visitors)}{' '}
              <span className={styles.muted}>{trendLabel(row?.trend ?? null)}</span>
            </dd>
          </div>
        )}
        <div>
          <dt>{t('places.columns.now')}</dt>
          <dd>{formatCount(row?.live)}</dd>
        </div>
        <div>
          <dt>{t('places.columns.fund')}</dt>
          <dd>{fund.status}</dd>
        </div>
        <div>
          <dt>{t('places.columns.role')}</dt>
          <dd>{roleLabel(place)}</dd>
        </div>
      </dl>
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
      <Notice>{t('place.overview.on_demand')}</Notice>
    </Section>
  );
}
