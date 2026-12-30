import { useBlueprints } from './context';

/** Where a button that places a copy puts it, and which blueprints can go there. */
export function usePlacing() {
  const blueprints = useBlueprints();
  const active = blueprints?.tabs?.tabs.find(({ id }) => id === blueprints.tabs?.active);
  return {
    label: active ? `Place in ${active.name}` : 'Place in scene',
    canPlace: (id: string) => blueprints?.session?.canPlace(id) ?? false,
  };
}
