import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as catalogs from '../../../lib/i18n/locales';
import type * as WidgetCatalog from './widget-catalog';

const KINDS = ['Button', 'Container', 'Dropdown', 'Image', 'Input', 'Label'];

describe.each(['en', ...Object.keys(catalogs)])('widget catalog in %s', locale => {
  let widgets: typeof WidgetCatalog;

  beforeEach(async () => {
    vi.resetModules();
    vi.doMock('../../../lib/logic/config', () => ({ getConfig: () => ({ locale }) }));
    widgets = await import('./widget-catalog');
  });

  afterEach(() => {
    vi.doUnmock('../../../lib/logic/config');
    vi.resetModules();
  });

  it('should have an icon for every kind of node', () => {
    expect(Object.keys(widgets.WIDGET_ICONS).sort()).toEqual(KINDS);
  });

  it('should show a container with the icon of the container', () => {
    const container = widgets.WIDGET_LIST.find(({ id }) => id === 'UiEntity');

    expect(widgets.WIDGET_ICONS.Container).toBe(container?.icon);
  });
});
