import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';
import { RENDERER } from '/shared/types/settings';

import { TitleBarReload } from './component';

describe('TitleBarReload', () => {
  beforeAll(() => {
    setCurrentLocale('en', flatten(en));
  });

  describe('when the renderer is Bevy', () => {
    it('should not show the reload button', () => {
      render(
        <TitleBarReload
          renderer={RENDERER.BEVY}
          onRefresh={vi.fn()}
        />,
      );
      expect(screen.queryByLabelText('refresh-inspector')).toBeNull();
    });
  });

  describe('when the renderer is Babylon', () => {
    it('should show the reload button', () => {
      render(
        <TitleBarReload
          renderer={RENDERER.BABYLON}
          onRefresh={vi.fn()}
        />,
      );
      expect(screen.getByLabelText('refresh-inspector')).toBeTruthy();
    });

    it('should reload the scene when clicked', () => {
      const onRefresh = vi.fn();
      render(
        <TitleBarReload
          renderer={RENDERER.BABYLON}
          onRefresh={onRefresh}
        />,
      );
      fireEvent.click(screen.getByLabelText('refresh-inspector'));
      expect(onRefresh).toHaveBeenCalledTimes(1);
    });
  });
});
