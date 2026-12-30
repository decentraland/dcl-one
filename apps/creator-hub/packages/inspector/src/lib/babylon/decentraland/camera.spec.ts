import * as BABYLON from '@babylonjs/core';

import { CameraManager } from './camera';
import type { EcsEntity } from './EcsEntity';
import { MIDDLE_BUTTON, RIGHT_BUTTON } from './mouse-utils';

describe('Camera manager', () => {
  let engine: BABYLON.Engine;
  let scene: BABYLON.Scene;
  beforeEach(() => {
    engine = new BABYLON.NullEngine();
    scene = new BABYLON.Scene(engine);
  });

  describe('when changing camera speed via mouse input', () => {
    let cameraManager: CameraManager;
    let mouseDown = {
      type: BABYLON.PointerEventTypes.POINTERDOWN,
      event: { pointerType: 'mouse' },
    } as unknown as BABYLON.PointerInfo;
    let mouseWheelUp = {
      type: BABYLON.PointerEventTypes.POINTERWHEEL,
      event: { deltaY: -240 },
    } as unknown as BABYLON.PointerInfo;
    let mouseWheelDown = {
      type: BABYLON.PointerEventTypes.POINTERWHEEL,
      event: { deltaY: 240 },
    } as unknown as BABYLON.PointerInfo;

    beforeEach(() => {
      cameraManager = new CameraManager(
        scene,
        document.createElement('canvas'),
        [0, 1, 2],
        1,
        1,
        1,
      );
      mouseDown = {
        type: BABYLON.PointerEventTypes.POINTERDOWN,
        event: { pointerType: 'mouse', button: RIGHT_BUTTON },
      } as unknown as BABYLON.PointerInfo;
      mouseWheelUp = {
        type: BABYLON.PointerEventTypes.POINTERWHEEL,
        event: { deltaY: -240, button: MIDDLE_BUTTON },
      } as unknown as BABYLON.PointerInfo;
      mouseWheelDown = {
        type: BABYLON.PointerEventTypes.POINTERWHEEL,
        event: { deltaY: 240, button: MIDDLE_BUTTON },
      } as unknown as BABYLON.PointerInfo;
    });
    it('should start with correct default speed', () => {
      expect(cameraManager.getSpeed()).toBe(1);
    });
    it('should not change speed if mouse button is not down', () => {
      scene.onPointerObservable.notifyObservers(mouseWheelDown);
      expect(cameraManager.getSpeed()).toBe(1);
    });
    it('should decrease speed if mouse button is down and mouse wheel is down', () => {
      scene.onPointerObservable.notifyObservers(mouseDown);
      scene.onPointerObservable.notifyObservers(mouseWheelDown);
      expect(cameraManager.getSpeed()).toBe(0);
    });
    it('should increase speed if mouse button is down and mouse wheel is up', () => {
      scene.onPointerObservable.notifyObservers(mouseDown);
      scene.onPointerObservable.notifyObservers(mouseWheelUp);
      expect(cameraManager.getSpeed()).toBe(2);
    });
  });

  describe('when focusing on an entity', () => {
    const focusOn = (src: string) => {
      const manager = new CameraManager(
        scene,
        document.createElement('canvas'),
        [0, 1, 2],
        1,
        1,
        1,
      );
      const entity = {
        ecsComponentValues: { gltfContainer: { src } },
        getHierarchyBoundingVectors: () => ({
          min: new BABYLON.Vector3(0, -80, 0),
          max: new BABYLON.Vector3(8, 1, 8),
        }),
      } as unknown as EcsEntity;
      manager.centerViewOnEntity(entity);
      const { startPos, endPos } = (manager as any).animation;
      return { startPos, endPos };
    };

    it('should aim at the surface of terrain water, not at the middle of its deep bounds', () => {
      const water = focusOn('assets/terrain/chunks/water-pond.0a1b2c3d.glb');
      const other = focusOn('assets/models/tower.glb');
      // The sphere around the flat surface is far smaller than the one around 81 m of bounds.
      const surface = new BABYLON.Vector3(4, 1, 4);
      const distance = (p: { x: number; y: number; z: number }) =>
        BABYLON.Vector3.Distance(new BABYLON.Vector3(p.x, p.y, p.z), surface);
      expect(distance(water.endPos)).toBeLessThan(30);
      expect(distance(other.endPos)).toBeGreaterThan(30);
    });
  });
});
