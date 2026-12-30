import type { Entity, IEngine } from '@dcl/ecs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import { requireTransformParent } from '../../rpc/scene/entity-args';
import { createOperations } from '../operations';
import { ROOT } from '../tree';
import { canHoldChildren, canRearrange, guardParts } from './switch';
import { getLinks, getTransforms } from './links';

describe('the parts of a copy', () => {
  let engine: IEngine;
  let top: Entity;
  let part: Entity;
  let other: Entity;

  beforeEach(() => {
    engine = createEngineContext().engine;
    const { addChild } = createOperations(engine);
    top = addChild(ROOT, 'Door');
    part = addChild(top, 'Handle');
    other = addChild(ROOT, 'Tree');
    getLinks(engine).create(top, { level: 'door', revision: '1', parts: [], overrides: [] });
  });

  describe('when the levels of the scene are open', () => {
    let letGo: () => void;

    beforeEach(() => {
      letGo = guardParts(engine);
    });

    it('should let the copy move but not its parts', () => {
      expect([top, part, other].map(entity => canRearrange(engine, entity))).toEqual([
        true,
        false,
        true,
      ]);
    });

    it('should take no new parts', () => {
      expect([top, part, other].map(entity => canHoldChildren(engine, entity))).toEqual([
        false,
        false,
        true,
      ]);
    });

    it('should let a scene tool change where a part stands, but not under what', () => {
      const { parent } = getTransforms(engine).get(part);
      expect(() => requireTransformParent(engine, part, parent)).not.toThrow();
      expect(() => requireTransformParent(engine, part, undefined)).not.toThrow();
      expect(() => requireTransformParent(engine, part, other)).toThrow(
        'part of a copy of a level',
      );
      expect(() => requireTransformParent(engine, other, top)).toThrow('is in a copy of a level');
    });

    it('should let go of them once closed', () => {
      letGo();
      expect(canRearrange(engine, part)).toBe(true);
      expect(canHoldChildren(engine, top)).toBe(true);
    });
  });

  it('should be like any other entity in a scene without', () => {
    expect(canRearrange(engine, part)).toBe(true);
    expect(canHoldChildren(engine, top)).toBe(true);
  });
});
