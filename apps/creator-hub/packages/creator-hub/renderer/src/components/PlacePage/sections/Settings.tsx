import { useState } from 'react';
import Alert from '/@/atoms/Alert';
import { Link, useNavigate } from 'react-router';
import Button from '/@/atoms/Button';

import { useDispatch } from '#store';
import type { Place } from '/@/lib/places';
import { actions as managementActions } from '/@/modules/store/management';
import { actions as placesActions } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { DefaultModal } from '../../Modals/DefaultModal';
import { Card, Section } from './Section';
import styles from './sections.module.css';

export function SettingsSection({ place }: { place: Place }) {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parentPath = place.world
    ? `/places/world/${encodeURIComponent(place.world)}`
    : place.landId
      ? `/places/land/${encodeURIComponent(place.landId)}`
      : null;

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
      void dispatch(placesActions.fetchPlaces());
      navigate('/places');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={t('place.settings.title')}
      description={t('place.settings.description')}
    >
      <Card title={t('place.settings.listing')}>
        <dl className={styles.details}>
          <dt>{t('place.settings.name')}</dt>
          <dd>{place.name}</dd>
          <dt>{t('place.settings.about')}</dt>
          <dd>{place.description || t('place.settings.no_description')}</dd>
        </dl>
        <p className={styles.muted}>{t('place.settings.edit_in_project')}</p>
      </Card>
      {parentPath && (
        <Card title={place.world ? t('place.settings.world') : t('place.settings.land')}>
          <p className={styles.muted}>{t('place.settings.parent_description')}</p>
          <Link to={parentPath}>
            {place.world
              ? t('place.settings.open_world', { world: place.world })
              : t('place.settings.open_land')}
          </Link>
        </Card>
      )}
      <Card title={t('place.settings.unpublish')}>
        <p className={styles.muted}>{t('place.settings.unpublish_description')}</p>
        {error && <Alert severity="error">{error}</Alert>}
        <div className={styles.buttons}>
          <Button
            variant="outline"
            tone="danger"
            onClick={() => setConfirming(true)}
          >
            {t('place.settings.unpublish_action')}
          </Button>
        </div>
      </Card>
      <DefaultModal
        open={confirming}
        title={t('place.settings.unpublish_confirm_title', { name: place.name })}
        body={t('place.settings.unpublish_description')}
        onClose={() => setConfirming(false)}
        secondary={{ label: t('place.cancel'), onClick: () => setConfirming(false) }}
        primary={{
          label: t('place.settings.unpublish_action'),
          onClick: unpublish,
          state: busy ? 'busy' : 'idle',
        }}
      />
    </Section>
  );
}
