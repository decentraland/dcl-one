import { STAGE_DEPTH } from '@dcl/inspector-bevy-protocol';

import {
  PARCEL_SIZE,
  nextSceneOffset,
  resolveSceneOriginParcel,
  sceneOffsetOf,
  shiftSelectionToOffset,
} from '../../../../agents/bevy/src/scene-origin';

// The Stage scene from the bug report: base -21,-6 inside parcels x -26..-9, y -6..9.
const stageParcels = [
  { x: -26, y: -6 },
  { x: -21, y: -6 },
  { x: -9, y: 9 },
];
const stageBase = { x: -21, y: -6 };

describe('resolveSceneOriginParcel', () => {
  describe('when the inspector has sent the base parcel', () => {
    it('should use the base parcel, not the parcels south-west corner', () => {
      expect(resolveSceneOriginParcel(stageParcels, stageBase)).toEqual(stageBase);
    });

    it('should use the base parcel before the engine has listed the parcels', () => {
      expect(resolveSceneOriginParcel([], stageBase)).toEqual(stageBase);
    });
  });

  describe('when the base parcel is not known yet', () => {
    it('should fall back to the parcels south-west corner', () => {
      expect(resolveSceneOriginParcel(stageParcels, null)).toEqual({ x: -26, y: -6 });
    });

    it('should return null when no parcels are known either', () => {
      expect(resolveSceneOriginParcel([], null)).toBeNull();
    });
  });

  describe('when the base parcel is the south-west corner', () => {
    it('should resolve the same origin with or without the base', () => {
      const parcels = [
        { x: 3, y: 4 },
        { x: 4, y: 4 },
        { x: 3, y: 5 },
      ];
      const base = { x: 3, y: 4 };
      expect(resolveSceneOriginParcel(parcels, base)).toEqual(
        resolveSceneOriginParcel(parcels, null),
      );
    });
  });
});

describe('sceneOffsetOf', () => {
  it('should place the origin parcel 16 m per parcel along x and z', () => {
    expect(sceneOffsetOf(stageBase)).toEqual({ x: -336, y: 0, z: -96 });
  });

  describe('when a spawn point is placed in front of an entity of the Stage scene', () => {
    // The engine places entity Transforms and spawn points relative to the base parcel.
    const entityLocalX = 64;
    const engineWorldX = stageBase.x * PARCEL_SIZE + entityLocalX;

    it('should put the spawn marker and the entity at the same engine-world position', () => {
      const origin = resolveSceneOriginParcel(stageParcels, stageBase)!;
      expect(sceneOffsetOf(origin).x + entityLocalX).toBe(engineWorldX);
    });

    describe('and the parcels south-west corner is taken as the origin instead of the base', () => {
      // Documents the reported bug, which the agent still reproduces until the base arrives.
      it('should save a marker dragged onto the entity 80 m east of it', () => {
        const wrongOrigin = resolveSceneOriginParcel(stageParcels, null)!;
        const savedLocalX = engineWorldX - sceneOffsetOf(wrongOrigin).x;
        expect(savedLocalX - entityLocalX).toBe(80);
      });
    });
  });
});

describe('nextSceneOffset', () => {
  describe('when neither the base nor any parcel is known', () => {
    it('should return null so the current offset stays', () => {
      expect(nextSceneOffset([], null, { x: 0, y: 0, z: 0 })).toBeNull();
    });
  });

  describe('when the base moves the origin away from the parcels south-west corner', () => {
    it('should return the base offset and report a change', () => {
      const current = sceneOffsetOf({ x: -26, y: -6 });
      expect(nextSceneOffset(stageParcels, stageBase, current)).toEqual({
        offset: { x: -336, y: 0, z: -96 },
        changed: true,
      });
    });
  });

  describe('when the base matches the offset already applied', () => {
    it('should return the same offset and report no change', () => {
      const current = sceneOffsetOf(stageBase);
      expect(nextSceneOffset(stageParcels, stageBase, current)).toEqual({
        offset: current,
        changed: false,
      });
    });
  });
});

describe('an open blueprint', () => {
  it('should be far below the scene, at the same x and z', () => {
    const scene = sceneOffsetOf(stageBase);
    const below = { ...scene, y: -STAGE_DEPTH };
    expect(nextSceneOffset(stageParcels, stageBase, scene, STAGE_DEPTH)).toEqual({
      offset: below,
      changed: true,
    });
    expect(nextSceneOffset(stageParcels, stageBase, below, STAGE_DEPTH).changed).toBe(false);
    expect(nextSceneOffset(stageParcels, stageBase, below)).toEqual({
      offset: scene,
      changed: true,
    });
  });
});

describe('shiftSelectionToOffset', () => {
  const previous = sceneOffsetOf({ x: -26, y: -6 });
  const next = sceneOffsetOf(stageBase);

  describe('when the offset moves', () => {
    it('should move every selected entity and the anchor by the change, keeping other fields', () => {
      const selection = {
        entities: [
          { id: 1, pos: { x: -400, y: 2, z: -90 } },
          { id: 2, pos: { x: -380, y: 0, z: -80 } },
        ],
        pos: { x: -390, y: 1, z: -85 },
      };
      expect(shiftSelectionToOffset(selection, previous, next)).toEqual({
        entities: [
          { id: 1, pos: { x: -320, y: 2, z: -90 } },
          { id: 2, pos: { x: -300, y: 0, z: -80 } },
        ],
        pos: { x: -310, y: 1, z: -85 },
      });
    });

    it('should keep an empty anchor empty', () => {
      expect(shiftSelectionToOffset({ entities: [], pos: null }, previous, next)).toEqual({
        entities: [],
        pos: null,
      });
    });
  });

  describe('when the offset does not move', () => {
    it('should return the selection unchanged', () => {
      const selection = {
        entities: [{ id: 1, pos: { x: 5, y: 0, z: 5 } }],
        pos: { x: 5, y: 0, z: 5 },
      };
      expect(shiftSelectionToOffset(selection, next, { ...next })).toEqual(selection);
    });
  });
});
