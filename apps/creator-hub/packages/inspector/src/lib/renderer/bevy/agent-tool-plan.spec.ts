import { rayKey, rotationToward, segmentBoxes } from '../../../../agents/bevy/src/tool-plan';

/** Turns a vector by a quaternion. */
const rotate = (
  q: { x: number; y: number; z: number; w: number },
  v: { x: number; y: number; z: number },
) => {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
};

const expectClose = (
  actual: { x: number; y: number; z: number },
  expected: { x: number; y: number; z: number },
) => {
  expect(actual.x).toBeCloseTo(expected.x, 5);
  expect(actual.y).toBeCloseTo(expected.y, 5);
  expect(actual.z).toBeCloseTo(expected.z, 5);
};

/**
 * The editor agent draws a tool's overlay lines as thin boxes, one per segment, and
 * sends the pointer ray only when it moves.
 */
describe('the agent tool plan', () => {
  describe('when turning a box toward a direction', () => {
    it.each([
      { x: 1, y: 0, z: 0 },
      { x: 0, y: 0, z: -1 },
      { x: 0, y: 1, z: 0 },
      { x: Math.SQRT1_2, y: -Math.SQRT1_2, z: 0 },
      { x: 0.48, y: 0.6, z: -0.64 },
    ])('should point the box length (+Z) along %o', d => {
      expectClose(rotate(rotationToward(d), { x: 0, y: 0, z: 1 }), d);
    });
  });

  describe('when splitting a polyline into boxes', () => {
    it('should give one box per segment at its middle, moved by the offset', () => {
      const boxes = segmentBoxes(
        [
          { x: 0, y: 0, z: 0 },
          { x: 2, y: 0, z: 0 },
          { x: 2, y: 0, z: 4 },
        ],
        { x: 16, y: 1, z: 32 },
      );
      expect(boxes).toHaveLength(2);
      expect(boxes[0].length).toBeCloseTo(2);
      expectClose(boxes[0].position, { x: 17, y: 1, z: 32 });
      expect(boxes[1].length).toBeCloseTo(4);
      expectClose(boxes[1].position, { x: 18, y: 1, z: 34 });
    });

    it('should skip segments with no length', () => {
      const p = { x: 1, y: 2, z: 3 };
      expect(segmentBoxes([p, { ...p }], { x: 0, y: 0, z: 0 })).toEqual([]);
    });

    it('should give nothing for a single point', () => {
      expect(segmentBoxes([{ x: 0, y: 0, z: 0 }], { x: 0, y: 0, z: 0 })).toEqual([]);
    });
  });

  describe('when keying a pointer ray', () => {
    const origin = { x: 1, y: 2, z: 3 };
    const direction = { x: 0, y: -1, z: 0 };

    it('should give the same key for float noise from a still camera', () => {
      expect(rayKey(origin, direction)).toBe(
        rayKey({ x: 1.000001, y: 2, z: 3 }, { x: 0, y: -0.999999, z: 0 }),
      );
    });

    it('should give a new key when the ray moves', () => {
      expect(rayKey(origin, direction)).not.toBe(rayKey({ x: 1.01, y: 2, z: 3 }, direction));
    });
  });
});
