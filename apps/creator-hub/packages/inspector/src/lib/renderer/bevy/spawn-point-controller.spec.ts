import { createSpawnPointController } from './spawn-point-controller';
import type { BevySpawnPointController } from './spawn-point-controller';

describe('createSpawnPointController', () => {
  let shown: Array<{ x: number; y: number; z: number } | null>;
  let resolved: { x: number; y: number; z: number } | null;
  let controller: BevySpawnPointController;

  beforeEach(() => {
    shown = [];
    resolved = { x: 2, y: 0, z: 2 };
    controller = createSpawnPointController({ show: p => shown.push(p) }, () => resolved);
  });

  describe('selection state', () => {
    it('should track the selected index + target and emit on change', () => {
      const events: Array<{ index: number | null; target: string | null }> = [];
      controller.onSelectionChange(e => events.push(e));

      controller.select(2);
      expect(controller.getSelectedIndex()).toBe(2);
      expect(controller.getSelectedTarget()).toBe('position');

      controller.selectCameraTarget(2);
      expect(controller.getSelectedTarget()).toBe('cameraTarget');

      controller.select(null);
      expect(controller.getSelectedIndex()).toBeNull();
      expect(controller.getSelectedTarget()).toBeNull();

      expect(events).toEqual([
        { index: 2, target: 'position' },
        { index: 2, target: 'cameraTarget' },
        { index: null, target: null },
      ]);
    });
  });

  describe('when the Scene metadata changes', () => {
    it('should clear a selection whose spawn point is gone', () => {
      const events: Array<{ index: number | null; target: string | null }> = [];
      controller.selectCameraTarget(1);
      controller.onSelectionChange(e => events.push(e));
      resolved = null;
      controller.dropMissingSelection();
      expect(controller.getSelectedIndex()).toBeNull();
      expect(events).toEqual([{ index: null, target: null }]);
    });

    it('should keep a selection whose spawn point is still there', () => {
      controller.select(0);
      controller.dropMissingSelection();
      expect(controller.getSelectedIndex()).toBe(0);
    });
  });

  describe('visibility state', () => {
    it('should track hidden names and emit on change', () => {
      const events: Array<{ name: string; visible: boolean }> = [];
      controller.onVisibilityChange(e => events.push(e));

      controller.setVisible(0, 'spawn1', false);
      expect(controller.isHidden('spawn1')).toBe(true);
      controller.setVisible(0, 'spawn1', true);
      expect(controller.isHidden('spawn1')).toBe(false);

      expect(events).toEqual([
        { name: 'spawn1', visible: false },
        { name: 'spawn1', visible: true },
      ]);
    });
  });

  describe('the move-handle', () => {
    it('should show the resolved position when a gizmo attaches', () => {
      resolved = { x: 2, y: 0, z: 2 };
      controller.attachGizmo(1, 'position', () => {});
      expect(shown).toEqual([{ x: 2, y: 0, z: 2 }]);
    });

    it('should re-show the handle for the attached index on setPosition', () => {
      controller.attachGizmo(1, 'position', () => {});
      controller.setPosition(1, 'position', { x: 5, y: 0, z: 7 } as never);
      expect(shown).toEqual([
        { x: 2, y: 0, z: 2 },
        { x: 5, y: 0, z: 7 },
      ]);
    });

    it('should NOT re-show the handle for a different index on setPosition', () => {
      controller.attachGizmo(1, 'position', () => {});
      shown.length = 0;
      controller.setPosition(3, 'position', { x: 1, y: 0, z: 1 } as never);
      expect(shown).toEqual([]);
    });

    it('should route a committed drag to the attached callback', () => {
      const moves: Array<{ index: number; pos: { x: number; y: number; z: number } }> = [];
      controller.attachGizmo(1, 'position', (index, p) =>
        moves.push({ index, pos: { x: p.x, y: p.y, z: p.z } }),
      );
      controller.handleGizmoCommit({ x: 9, y: 0, z: 4 });
      expect(moves).toEqual([{ index: 1, pos: { x: 9, y: 0, z: 4 } }]);
    });

    it('should re-resolve and re-show the attached handle on refreshHandle', () => {
      controller.attachGizmo(1, 'position', () => {});
      resolved = { x: 8, y: 0, z: 9 };
      controller.refreshHandle();
      expect(shown).toEqual([
        { x: 2, y: 0, z: 2 },
        { x: 8, y: 0, z: 9 },
      ]);
    });

    it('should no-op refreshHandle when nothing is attached', () => {
      controller.refreshHandle();
      expect(shown).toEqual([]);
    });

    it('should hide the handle and ignore commits after detach', () => {
      const moves: unknown[] = [];
      controller.attachGizmo(1, 'position', (i, p) => moves.push([i, p]));
      shown.length = 0;
      controller.detachGizmo();
      expect(shown).toEqual([null]);
      controller.handleGizmoCommit({ x: 1, y: 0, z: 1 });
      expect(moves).toEqual([]);
    });
  });
});
