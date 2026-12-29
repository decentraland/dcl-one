import { Quaternion } from '@dcl/ecs-math';

import { boxHull } from './gltf-hulls';
import { isHullInArea } from './screen-area';

describe('isHullInArea', () => {
  // At z = 10 this camera sees 20 m up and down, and 40 m across at an aspect of 2.
  const camera = {
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    fovY: Math.PI / 2,
  };
  const aspect = 2;
  const cubeAt = (x: number, y: number, z: number, half = 1) =>
    boxHull([x - half, y - half, z - half], [x + half, y + half, z + half]);
  const leftHalf = { left: 0, top: 0, right: 0.5, bottom: 1 };
  const topHalf = { left: 0, top: 0, right: 1, bottom: 0.5 };

  it('should match an item fully inside the area', () => {
    expect(isHullInArea(cubeAt(-5, 0, 10), camera, aspect, leftHalf)).toBe(true);
    expect(isHullInArea(cubeAt(0, 5, 10), camera, aspect, topHalf)).toBe(true);
  });

  it('should match an item partly inside the area', () => {
    expect(isHullInArea(cubeAt(0.9, 0, 10), camera, aspect, leftHalf)).toBe(true);
  });

  it('should not match an item outside the area', () => {
    expect(isHullInArea(cubeAt(5, 0, 10), camera, aspect, leftHalf)).toBe(false);
    expect(isHullInArea(cubeAt(0, -5, 10), camera, aspect, topHalf)).toBe(false);
  });

  it('should match when the area is drawn inside a large item', () => {
    const small = { left: 0.5, top: 0.5, right: 0.51, bottom: 0.51 };
    expect(isHullInArea(cubeAt(0, 0, 10, 4), camera, aspect, small)).toBe(true);
  });

  it('should not match an area that only touches the bounding rectangle of a slanted item', () => {
    const slanted = [
      { x: -10, y: -5, z: 10 },
      { x: 10, y: 5, z: 10 },
      { x: 10, y: 5.1, z: 10 },
    ];
    const corner = { left: 0.26, top: 0.26, right: 0.35, bottom: 0.35 };
    expect(isHullInArea(slanted, camera, aspect, corner)).toBe(false);
  });

  it('should not match an item behind the camera', () => {
    expect(
      isHullInArea(cubeAt(0, 0, -10), camera, aspect, { left: 0, top: 0, right: 1, bottom: 1 }),
    ).toBe(false);
  });

  it('should match the part in front of the camera of an item that surrounds it', () => {
    const floor = boxHull([-20, -2, -20], [20, -1, 20]);
    const bottom = { left: 0.4, top: 0.9, right: 0.6, bottom: 1 };
    const top = { left: 0.4, top: 0, right: 0.6, bottom: 0.1 };
    expect(isHullInArea(floor, camera, aspect, bottom)).toBe(true);
    expect(isHullInArea(floor, camera, aspect, top)).toBe(false);
  });

  it('should follow the position and rotation of the camera', () => {
    const turned = {
      ...camera,
      position: { x: 5, y: 0, z: 0 },
      rotation: Quaternion.fromEulerDegrees(0, 90, 0),
    };
    // Facing +X, the camera has +Z on its left.
    expect(isHullInArea(cubeAt(15, 0, 5), turned, aspect, leftHalf)).toBe(true);
    expect(isHullInArea(cubeAt(15, 0, -5), turned, aspect, leftHalf)).toBe(false);
  });

  it('should match a single point', () => {
    expect(isHullInArea([{ x: -5, y: 0, z: 10 }], camera, aspect, leftHalf)).toBe(true);
    expect(isHullInArea([{ x: 5, y: 0, z: 10 }], camera, aspect, leftHalf)).toBe(false);
  });
});
