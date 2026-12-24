import type { Entity } from '@dcl/ecs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import { createOperations } from '../operations';
import { createStageContainer, isStaged } from '../stage';
import { ROOT } from '../tree';
import type { Blueprint } from './blueprint';
import { buildBlueprint, selectParts } from './create';
import type { Place } from './document';
import { buildContents, getPlace, openContents } from './document';
import { getTransforms } from './links';
import { getNames, TOP_PART } from './parts';

const ID = { id: 'gate', path: 'assets/blueprints/gate/blueprint.json' };

function createGate(): Blueprint {
  const { engine } = createEngineContext();
  const { addChild } = createOperations(engine);
  const gate = addChild(ROOT, 'Gate');
  addChild(gate, 'Wheel_3');
  const wing = addChild(gate, 'Wing');
  addChild(wing, 'Handle');
  getTransforms(engine).getMutable(gate).scale = { x: 2, y: 2, z: 2 };
  getTransforms(engine).getMutable(wing).position = { x: 1, y: 0, z: 0 };
  return buildBlueprint(engine, selectParts(engine, [gate]), { ...ID, name: 'Gate' }).blueprint;
}

function openGate(place: Place = []) {
  const blueprint = createGate();
  const used: Entity[] = [];
  const { engine } = createEngineContext({
    entityContainer: createStageContainer(entity => used.push(entity)),
  });
  const contents = openContents(engine, blueprint, place);
  const partOf = (part: number) => [...contents.parts].find(([, other]) => other === part)![0];
  const build = () => buildContents(engine, contents, ID).blueprint;
  return { blueprint, engine, contents, used, build, partOf, operations: createOperations(engine) };
}

const IDENTITY = {
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

describe('an open blueprint', () => {
  it('should give back the same blueprint when nothing changed', () => {
    const { blueprint, build } = openGate();
    expect(build().revision).toBe(blueprint.revision);
  });

  it('should only use numbers that no scene has', () => {
    const { used, contents } = openGate([IDENTITY, IDENTITY]);
    expect(used.every(isStaged)).toBe(true);
    expect(used).toHaveLength(contents.parts.size + 1);
  });

  it('should stand where the copy stood, which is not saved', () => {
    const { engine: scene } = createEngineContext();
    const { addChild } = createOperations(scene);
    const Transform = getTransforms(scene);
    const hill = addChild(ROOT, 'Hill');
    const copy = addChild(hill, 'Gate');
    Transform.getMutable(hill).position = { x: 5, y: 1, z: 0 };
    Transform.getMutable(copy).position = { x: 0, y: 0, z: 3 };

    const { blueprint, engine, contents, build } = openGate(getPlace(scene, copy));
    const top = getTransforms(engine).get(contents.top);
    expect(top.position).toMatchObject({ x: 0, y: 0, z: 3 });
    expect(top.scale).toMatchObject({ x: 2, y: 2, z: 2 });
    expect(getTransforms(engine).get(top.parent!).position).toMatchObject({ x: 5, y: 1, z: 0 });
    expect(build().revision).toBe(blueprint.revision);
  });

  it('should keep the numbers of its parts, and give a new one the next', () => {
    const { blueprint, contents, operations, partOf, build } = openGate();
    const handle = [...blueprint.parts].find(([, { name }]) => name === 'Handle')![0];
    operations.removeEntity(partOf(handle));
    operations.addChild(contents.top, 'Lamp');
    const saved = build();
    const names = new Map([...saved.parts].map(([part, { name }]) => [part, name]));
    expect(names.has(handle)).toBe(false);
    expect(names.get(blueprint.nextPart)).toBe('Lamp');
    expect(saved.nextPart).toBe(blueprint.nextPart + 1);
  });

  it('should be the saved one again once an edit is taken back', () => {
    const { engine, blueprint, contents, operations, build } = openGate();
    const lamp = operations.addChild(contents.top, 'Lamp');
    expect(build().revision).not.toBe(blueprint.revision);
    operations.removeEntity(lamp);
    getTransforms(engine).getMutable(contents.top).position = { x: 9, y: 9, z: 9 };
    expect(build().revision).toBe(blueprint.revision);
  });

  it('should take its name from the entity at its top', () => {
    const { engine, contents, build } = openGate();
    getNames(engine).createOrReplace(contents.top, { value: 'Portal' });
    expect(build().name).toBe('Portal');
    expect(build().parts.get(TOP_PART)!.name).toBe('Portal');
  });
});
