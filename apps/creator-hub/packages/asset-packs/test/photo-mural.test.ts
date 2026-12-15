import { describe, expect, it } from 'vitest';
import composite from '../packs/smart_items/assets/photo_mural/composite.json';

type Values = { value: { path?: string; jsonPayload?: string }[] };

const values = (name: string) =>
  (composite.components.find(c => c.name === name)!.data as unknown as { '0': { json: Values } })[
    '0'
  ].json.value;

describe('Photo Mural', () => {
  it('should call its own script from the Reset action, wherever the item is installed', () => {
    const [reset] = values('asset-packs::Actions');
    const [script] = values('asset-packs::Script');

    expect(JSON.parse(reset.jsonPayload!).scriptPath).toBe(script.path);
    expect(script.path).toBe('{assetPath}/photoMural.ts');
  });
});
