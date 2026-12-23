import type { Entity, IEngine } from '@dcl/ecs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import { getConfig } from '../../logic/config';
import { createOperations } from '../operations';
import { ROOT } from '../tree';
import { getLinks } from './parts';
import { canHoldChildren, canRearrange } from './switch';

vi.mock('../../logic/config', () => ({
  getConfig: vi.fn(() => ({ experimentalTools: [] })),
}));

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
    getLinks(engine).create(top, { blueprint: 'door', revision: '1', parts: [], overrides: [] });
  });

  const setTools = (experimentalTools: string[]) =>
    vi.mocked(getConfig).mockReturnValue({ experimentalTools } as ReturnType<typeof getConfig>);

  describe('when blueprints are on', () => {
    beforeEach(() => setTools(['dcl.blueprints']));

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
  });

  describe('when blueprints are off', () => {
    it('should be like any other entity', () => {
      setTools([]);
      expect(canRearrange(engine, part)).toBe(true);
      expect(canHoldChildren(engine, top)).toBe(true);
    });
  });
});
