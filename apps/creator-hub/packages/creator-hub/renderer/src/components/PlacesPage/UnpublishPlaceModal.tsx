import { useState } from 'react';
import Alert from '/@/atoms/Alert';

import { useDispatch } from '#store';
import type { Place } from '/@/lib/places';
import { actions as managementActions } from '/@/modules/store/management';
import { actions as placesActions } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { DefaultModal } from '../Modals/DefaultModal';

/** Asks before taking a place's scene down from its World or LAND, then reads the list again. */
export function UnpublishPlaceModal({ place, onClose }: { place: Place; onClose: () => void }) {
  const dispatch = useDispatch();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const unpublish = async () => {
    setBusy(true);
    setError(null);
    try {
      const base = `${place.base.x},${place.base.y}`;
      if (place.world) {
        await dispatch(
          managementActions.unpublishWorldScene({ worldName: place.world, sceneCoord: base }),
        ).unwrap();
      } else {
        await dispatch(
          managementActions.unpublishLandScene({ scene: { base, parcels: place.parcels } }),
        ).unwrap();
      }
      void dispatch(placesActions.fetchPlaces({ fresh: true }));
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DefaultModal
      open
      title={t('place.unpublish.confirm_title', { name: place.name })}
      body={
        <>
          {t('place.unpublish.description')}
          {error && <Alert severity="error">{error}</Alert>}
        </>
      }
      onClose={onClose}
      secondary={{ label: t('place.cancel'), onClick: onClose }}
      primary={{
        label: t('place.unpublish.action'),
        onClick: unpublish,
        state: busy ? 'busy' : 'idle',
      }}
    />
  );
}
