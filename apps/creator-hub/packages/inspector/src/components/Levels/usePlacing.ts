import { t } from '../../lib/i18n';
import { useLevels } from './context';

/** Where a button that places a copy puts it, and which levels can go there. */
export function usePlacing() {
  const levels = useLevels();
  const active = levels?.tabs?.tabs.find(({ id }) => id === levels.tabs?.active);
  return {
    label: active ? t('Place in {name}', { name: active.name }) : t('Place in scene'),
    canPlace: (id: string) => levels?.session?.canPlace(id) ?? false,
  };
}
