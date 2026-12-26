import { getOverrideLabel } from './labels';

describe('getOverrideLabel', () => {
  it.each([
    ['core-schema::Name', [], 'Name'],
    ['core::Transform', ['scale'], 'Transform › Scale'],
    [
      'core::Material',
      ['material', 'pbr', 'albedoColor'],
      'Material › Material › Pbr › Albedo Color',
    ],
    [
      'asset-packs::Actions-v1',
      ['value', 'action:Open door', 'jsonPayload'],
      'Actions › Open door › Json Payload',
    ],
    ['asset-packs::Triggers', ['value', 'trigger:on_click:'], 'Triggers › On click'],
    [
      'asset-packs::Script',
      ['value', 'script:assets/scripts/Door.ts', 'layout', 'params', 'openSpeed', 'value'],
      'Script › Door.ts › Open Speed',
    ],
  ])('should say what is changed in %s %j', (component, path, label) => {
    expect(getOverrideLabel({ component, path })).toBe(label);
  });
});
