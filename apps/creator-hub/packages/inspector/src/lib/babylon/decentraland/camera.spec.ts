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
    /** An entity whose model, if it has one, is a box between two heights. */
    const entity = (src?: string, bottom = 0, top = 0) => {
      const node = new BABYLON.TransformNode('entity', scene);
      Object.assign(node, { ecsComponentValues: src ? { gltfContainer: { src } } : {} });
      if (src) {
        const model = BABYLON.MeshBuilder.CreateBox(
          'model',
          { width: 8, depth: 8, height: top - bottom },
          scene,
        );
        model.position.set(4, (top + bottom) / 2, 4);
        model.parent = node;
      }
      return node as unknown as EcsEntity;
    };

    /** How far from the middle of the surface, 1 m up, the camera ends. */
    const distanceOnFocus = (target: EcsEntity) => {
      const manager = new CameraManager(
        scene,
        document.createElement('canvas'),
        [0, 1, 2],
        1,
        1,
        1,
      );
      manager.centerViewOnEntity(target);
      const { x, y, z } = (manager as any).animation.endPos;
      return BABYLON.Vector3.Distance(new BABYLON.Vector3(x, y, z), new BABYLON.Vector3(4, 1, 4));
    };

    it('should aim at the surface of terrain water, not at the middle of its deep bounds', () => {
      // The sphere around the flat surface is far smaller than the one around 81 m of bounds.
      const water = entity('assets/terrain/chunks/water-pond.0a1b2c3d.glb', -80, 1);
      expect(distanceOnFocus(water)).toBeLessThan(30);
      expect(distanceOnFocus(entity('assets/models/tower.glb', -80, 1))).toBeGreaterThan(30);
    });

    it('should aim at the ground of a terrain with water under it, not below it', () => {
      const terrain = entity();
      entity('assets/terrain/chunks/0_0.0a1b2c3d.glb', 0, 2).parent = terrain;
      entity('assets/terrain/chunks/water-pond.0a1b2c3d.glb', -80, 1).parent = terrain;
      expect(distanceOnFocus(terrain)).toBeLessThan(30);
    });
  });

  describe('when flying the camera to a pose', () => {
    const MIN_Y = 1;
    const TARGET = { x: 0, y: 0, z: 0 };
    let cameraManager: CameraManager;

    const drawFrame = (ms = 16) => {
      vi.spyOn(engine, 'getDeltaTime').mockReturnValue(ms);
      scene.render();
    };
    const getPosition = () => cameraManager.getCamera().position.asArray();

    beforeEach(() => {
      cameraManager = new CameraManager(scene, document.createElement('canvas'), [1], 0, MIN_Y, 1);
    });
    it.each([0, 0.4])('should go under the lowest height in %d s', seconds => {
      cameraManager.flyTo({ x: 3, y: 0.5, z: 3 }, TARGET, seconds);
      [200, 200, 16].forEach(ms => drawFrame(ms));
      expect(getPosition()).toEqual([3, 0.5, 3]);
    });
    it('should keep to the lowest height again once it was over it', () => {
      cameraManager.flyTo({ x: 3, y: 0.5, z: 3 }, TARGET, 0);
      drawFrame();
      cameraManager.getCamera().position.y = 2;
      drawFrame();
      cameraManager.getCamera().position.y = 0.5;
      drawFrame();
      expect(getPosition()[1]).toBe(MIN_Y);
    });
    it('should stop the flight it is on when it goes somewhere at once', () => {
      cameraManager.flyTo({ x: 9, y: 9, z: 9 }, TARGET, 0.4);
      drawFrame();
      cameraManager.flyTo({ x: 3, y: 4, z: 3 }, TARGET, 0);
      [200, 300].forEach(ms => drawFrame(ms));
      expect(getPosition()).toEqual([3, 4, 3]);
    });
  });
});
