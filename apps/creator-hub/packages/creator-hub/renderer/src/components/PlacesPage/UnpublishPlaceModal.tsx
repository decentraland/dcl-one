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
      // `.unwrap()` throws the thunk's serialized error, a plain object with a `message`.
      const message = (failure as { message?: unknown } | null)?.message;
      setError(typeof message === 'string' && message ? message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  // While the unpublish runs the dialog stays open, so its answer can't close another one.
  const close = () => {
    if (!busy) onClose();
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
      onClose={close}
      secondary={{ label: t('place.cancel'), onClick: close }}
      primary={{
        label: t('place.unpublish.action'),
        onClick: unpublish,
        state: busy ? 'busy' : 'idle',
      }}
    />
  );
}
