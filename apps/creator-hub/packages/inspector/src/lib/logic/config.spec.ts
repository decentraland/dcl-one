import { getConfig } from './config';

describe('getConfig experimentalTools', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    delete (globalThis as { InspectorConfig?: unknown }).InspectorConfig;
  });

  it('is empty when the host turns no tool on', () => {
    expect(getConfig().experimentalTools).toEqual([]);
  });

  it('reads the comma-separated ids from the URL', () => {
    window.history.replaceState(null, '', '/?experimentalTools=dcl.terrain,%20dcl.blocks,');
    expect(getConfig().experimentalTools).toEqual(['dcl.terrain', 'dcl.blocks']);
  });

  it('falls back to the global config', () => {
    (globalThis as { InspectorConfig?: unknown }).InspectorConfig = {
      experimentalTools: ['dcl.terrain'],
    };
    expect(getConfig().experimentalTools).toEqual(['dcl.terrain']);
  });
});
