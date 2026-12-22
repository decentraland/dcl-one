import { useCallback } from 'react';
import Button from '/@/atoms/Button';

import { analytics as tracking, misc } from '#preload';
import { useSnackbar } from '/@/hooks/useSnackbar';
import type { Place } from '/@/lib/places';
import { t } from '/@/modules/store/translation/utils';
import { CREATE_EVENT_URL, getSceneJumpInDeeplink, getSceneJumpInUrl } from '/@/modules/utils';

import styles from './PlacePage.module.css';

/** The place's own actions, in the page header: jump in, copy its URL and create an event. */
export function PlaceActions({ place }: { place: Place }) {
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
    <div className={styles.actions}>
      {CREATE_EVENT_URL && (
        <Button
          variant="outline"
          tone="neutral"
          onClick={() => void misc.openExternal(CREATE_EVENT_URL)}
        >
          {t('analytics.detail.actions.create_event')}
        </Button>
      )}
      <Button
        variant="outline"
        tone="neutral"
        onClick={copyUrl}
      >
        {t('analytics.detail.actions.copy_url')}
      </Button>
      <Button onClick={jumpIn}>{t('analytics.detail.actions.jump_in')}</Button>
    </div>
  );
}
