import type { Entity } from '@dcl/ecs';

import {
  fromPartName,
  toPartName,
} from '../../../../../../../../library/js-sdk-toolchain/packages/@dcl/sdk/src/network/level-parts';
import { createPartNumber, getInnerPartNumber } from './part-numbers';

const LAST_RANDOM = 1 - Number.EPSILON / 2;

/** The part that another player takes this one for. */
const readName = (part: number) =>
  fromPartName({ networkId: 1, entityId: toPartName(part) as number as Entity });

describe('the number of a part that is added to a level', () => {
  afterEach(() => void vi.restoreAllMocks());

  const free = () => false;

  it('should be one that players of the SDK know from each other, up to the last one', () => {
    for (const random of [0, 0.5, LAST_RANDOM]) {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const part = createPartNumber(free);
      expect(readName(part)).toBe(part);
    }
  });

  it('should use all numbers that the SDK has a name for', () => {
    vi.spyOn(Math, 'random').mockReturnValue(LAST_RANDOM);
    expect(readName(createPartNumber(free) + 1)).toBeUndefined();
  });

  it('should be such a one for a part of a level inside too', () => {
    for (let part = 512; part < 2512; part++) {
      const number = getInnerPartNumber(600, part, free);
      expect(number).toBeGreaterThan(0xffff);
      expect(readName(number)).toBe(number);
    }
  });
});
