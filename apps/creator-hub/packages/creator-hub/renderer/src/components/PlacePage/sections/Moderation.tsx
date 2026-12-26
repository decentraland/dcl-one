import type { Place } from '/@/lib/places';
import { sceneAdmins, sceneBans, type SceneTarget } from '/@/lib/sceneTools';
import { t } from '/@/modules/store/translation/utils';

import { useSceneData } from '../useSceneData';
import { AddressList } from './AddressList';
import { shortAddress } from '../../LandDetailPage/access/useDisplayName';
import { DataState, Section } from './Section';

type Props = { place: Place; refresh: () => Promise<SceneTarget | null> };

export function AdminsSection({ place, refresh }: Props) {
  const { state, reload } = useSceneData(() => sceneAdmins.list(place, refresh), [place.entityId]);
  return (
    <Section
      title={t('place.admins.title')}
      description={t('place.admins.description')}
    >
      <DataState
        state={state}
        onRetry={reload}
      >
        {admins => (
          <AddressList
            label={t('place.admins.title')}
            entries={admins
              .filter(admin => admin.admin)
              .map(admin => ({
                address: admin.admin,
                name: admin.name,
                removable: admin.canBeRemoved !== false,
                detail:
                  admin.canBeRemoved === false
                    ? t('place.admins.permanent')
                    : admin.added_by
                      ? t('place.admins.added_by', { address: shortAddress(admin.added_by) })
                      : undefined,
              }))}
            empty={t('place.admins.empty')}
            addLabel={t('place.admins.add')}
            removeLabel={entry => t('place.admins.remove', { name: entry.name || entry.address })}
            onAdd={async address => {
              await sceneAdmins.add(place, address, refresh);
              await reload();
            }}
            onRemove={async address => {
              await sceneAdmins.remove(place, address, refresh);
              await reload();
            }}
          />
        )}
      </DataState>
    </Section>
  );
}

export function BansSection({ place, refresh }: Props) {
  const { state, reload } = useSceneData(() => sceneBans.list(place, refresh), [place.entityId]);
  return (
    <Section
      title={t('place.bans.title')}
      description={t('place.bans.description')}
    >
      <DataState
        state={state}
        onRetry={reload}
      >
        {bans => (
          <AddressList
            label={t('place.bans.title')}
            entries={bans.map(ban => ({
              address: ban.bannedAddress,
              name: ban.name,
              removable: true,
            }))}
            empty={t('place.bans.empty')}
            addLabel={t('place.bans.add')}
            removeLabel={entry => t('place.bans.remove', { name: entry.name || entry.address })}
            onAdd={async address => {
              await sceneBans.add(place, address, refresh);
              await reload();
            }}
            onRemove={async address => {
              await sceneBans.remove(place, address, refresh);
              await reload();
            }}
          />
        )}
      </DataState>
    </Section>
  );
}
