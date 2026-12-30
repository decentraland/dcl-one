import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import type { ScenePreviewState } from '../../../hooks/useScenePreview';
import { GizmoType } from '../../../lib/utils/gizmo';
import BevyGizmos from './BevyGizmos';

const mocks = vi.hoisted(() => ({
  preview: 'stopped' as ScenePreviewState | null,
  tool: null as unknown,
  setPreferredGizmo: vi.fn(),
}));

vi.mock('../../../lib/tools/active', () => ({ useActiveTool: () => mocks.tool }));

vi.mock('../../../hooks/sdk/useSdk', () => ({
  useSdk: () => ({
    renderer: {
      spawnPoints: { getSelectedIndex: () => null, onSelectionChange: () => () => {} },
    },
    components: { Selection: { has: () => false } },
    operations: {
      getPreferredGizmo: () => GizmoType.FREE,
      setPreferredGizmo: mocks.setPreferredGizmo,
    },
  }),
}));
vi.mock('../../../hooks/sdk/useSelectedEntity', () => ({ useSelectedEntity: () => null }));
vi.mock('../../../hooks/sdk/useComponentValue', () => ({
  useComponentValue: () => [{ gizmo: GizmoType.FREE }, vi.fn()],
}));
vi.mock('../../../hooks/editor/useSnap', () => ({
  useSnapToggle: () => ({ isEnabled: true, toggle: vi.fn() }),
  useSnapState: () => ['0', vi.fn()],
}));
vi.mock('../../../hooks/editor/useGizmoAlignment', () => ({
  useGizmoAlignment: () => ({ isGizmoWorldAligned: false, setGizmoWorldAligned: vi.fn() }),
}));
vi.mock('../../../hooks/useScenePreview', () => ({ useScenePreview: () => mocks.preview }));

const TOOLS = ['Free movement tool', 'Translation tool', 'Rotation tool', 'Scaling tool'];
const toolsDisabled = () =>
  TOOLS.map(name => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled);

describe('BevyGizmos tool buttons', () => {
  afterEach(cleanup);

  describe('when the preview is running', () => {
    beforeEach(() => {
      mocks.preview = 'running';
      render(<BevyGizmos />);
    });

    it('should disable every tool', () => {
      expect(toolsDisabled()).toEqual([true, true, true, true]);
    });
  });

  describe.each<ScenePreviewState | null>(['paused', 'stopped', null])(
    'when the preview is %s',
    state => {
      beforeEach(() => {
        mocks.preview = state;
        render(<BevyGizmos />);
      });

      it('should let every tool be picked, even with nothing selected', () => {
        expect(toolsDisabled()).toEqual([false, false, false, false]);
      });
    },
  );

  describe('when an editor tool has the viewport', () => {
    const perform = vi.fn(async () => {});
    const open = (arranging: boolean) => {
      mocks.tool = {
        tool: { arrange: { start: 'arrange', active: () => arranging } },
        state: {},
        perform,
      };
      render(<BevyGizmos />);
    };
    const pressed = () =>
      TOOLS.filter(
        name => screen.getByRole('button', { name }).getAttribute('aria-pressed') === 'true',
      );

    beforeEach(() => {
      mocks.preview = 'stopped';
      perform.mockClear();
    });
    afterEach(() => {
      mocks.tool = null;
    });

    it('should show no gizmo in use, and take the viewport with the one pressed', () => {
      open(false);
      expect(pressed()).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: 'Translation tool' }));
      expect(mocks.setPreferredGizmo).toHaveBeenLastCalledWith(GizmoType.POSITION);
      expect(perform).toHaveBeenCalledWith('arrange');
    });

    it('should switch gizmos as usual once it has it', () => {
      open(true);
      expect(pressed()).toEqual(['Free movement tool']);
      fireEvent.click(screen.getByRole('button', { name: 'Scaling tool' }));
      expect(pressed()).toEqual(['Scaling tool']);
      expect(perform).not.toHaveBeenCalled();
    });
  });
});
