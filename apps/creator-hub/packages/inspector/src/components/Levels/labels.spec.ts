import { describeEvent, getOverrideLabel } from './labels';

describe('getOverrideLabel', () => {
  it.each([
    ['core-schema::Name', [], 'Name'],
    ['core::Transform', ['scale'], 'Scale'],
    ['core::Material', ['material', 'pbr', 'albedoColor'], 'Material › Albedo Color'],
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

describe('describeEvent', () => {
  it.each([
    [2, '2 copies updated'],
    [0, undefined],
    [null, 'Its copies stay as they were: they would get too many parts at once'],
  ])('should say what became of the copies: %s updated', (updated, description) => {
    expect(describeEvent({ kind: 'saved', name: 'Gate', updated, kept: [] })).toMatchObject({
      severity: 'success',
      message: 'Gate saved',
      description,
    });
  });
});
