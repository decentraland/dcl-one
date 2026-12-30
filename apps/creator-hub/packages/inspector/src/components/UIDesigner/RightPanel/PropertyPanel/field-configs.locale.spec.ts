import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as catalogs from '../../../../lib/i18n/locales';
import type * as FieldConfigs from './field-configs';

describe.each(['en', ...Object.keys(catalogs)])('property groups in %s', locale => {
  let configs: typeof FieldConfigs;

  beforeEach(async () => {
    vi.resetModules();
    vi.doMock('../../../../lib/logic/config', () => ({ getConfig: () => ({ locale }) }));
    configs = await import('./field-configs');
  });

  afterEach(() => {
    vi.doUnmock('../../../../lib/logic/config');
    vi.resetModules();
  });

  it('should have the same ids in the same order, with the events last', () => {
    expect(configs.buildGroups('Button').map(({ id }) => id)).toEqual([
      'Position',
      'Layout',
      'Button',
      'Text',
      'Style',
      'Mouse Events',
    ]);
    expect(configs.buildGroups('Input').map(({ id }) => id)).toEqual([
      'Position',
      'Layout',
      'Input',
      'Style',
      'Input Events',
      'Mouse Events',
    ]);
  });
});
