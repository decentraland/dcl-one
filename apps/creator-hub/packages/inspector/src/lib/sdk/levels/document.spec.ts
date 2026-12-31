import type { Entity } from '@dcl/ecs';

import { createEngineContext } from '../../data-layer/host/utils/engine';
import type { EditorComponents, SdkComponents } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';
import { createOperations } from '../operations';
import { createStageContainer, isStaged } from '../stage';
import { ROOT } from '../tree';
import { buildLevel, selectParts } from './create';
import type { Place } from './document';
import { buildContents, getPlace, mergeContents, openContents } from './document';
import type { Level } from './level';
import { getTransforms } from './links';
import { getNames, TOP_PART } from './parts';

const ID = { id: 'gate', path: 'assets/levels/gate/level.json' };

function createGate(): Level {
  const { engine } = createEngineContext();
  const { addChild } = createOperations(engine);
  const gate = addChild(ROOT, 'Gate');
  addChild(gate, 'Wheel_3');
  const wing = addChild(gate, 'Wing');
  addChild(wing, 'Handle');
  getTransforms(engine).getMutable(gate).scale = { x: 2, y: 2, z: 2 };
  getTransforms(engine).getMutable(wing).position = { x: 1, y: 0, z: 0 };
  return buildLevel(engine, selectParts(engine, [gate]), { ...ID, name: 'Gate' }).level;
}

type Tween = SdkComponents['Tween'];

/** A smart platform, which holds the place where it stands in its Tween. */
function createLift(distance: number): Level {
  const { engine } = createEngineContext();
  const { addChild } = createOperations(engine);
  const lift = addChild(ROOT, 'Lift');
  const Config = engine.getComponent(EditorComponentNames.Config) as EditorComponents['Config'];
  Config.create(lift, {
    componentName: 'Vertical Platform',
    fields: [{ name: 'Tween', type: CoreComponents.TWEEN }],
  } as never);
  const start = { x: 0, y: 0, z: 0 };
  (engine.getComponent(CoreComponents.TWEEN) as Tween).create(lift, {
    duration: 1000,
    easingFunction: 0,
    mode: { $case: 'move', move: { start, end: { ...start, y: distance } } },
  });
  return buildLevel(engine, selectParts(engine, [lift]), { ...ID, name: 'Lift' }).level;
}

function openGate(place: Place = [], level = createGate()) {
  const used: Entity[] = [];
  const { engine } = createEngineContext({
    entityContainer: createStageContainer(entity => used.push(entity)),
  });
  const contents = openContents(engine, level, place);
  const partOf = (part: number) => [...contents.parts].find(([, other]) => other === part)![0];
  const build = () => buildContents(engine, contents, ID).level;
  return { level, engine, contents, used, build, partOf, operations: createOperations(engine) };
}

const IDENTITY = {
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0, w: 1 },
  scale: { x: 1, y: 1, z: 1 },
};

describe('an open level', () => {
  it('should give back the same level when nothing changed', () => {
    const { build, level } = openGate();
    expect(build().revision).toBe(level.revision);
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

    const { level, engine, contents, build } = openGate(getPlace(scene, copy));
    const top = getTransforms(engine).get(contents.top);
    expect(top.position).toMatchObject({ x: 0, y: 0, z: 3 });
    expect(top.scale).toMatchObject({ x: 2, y: 2, z: 2 });
    expect(getTransforms(engine).get(top.parent!).position).toMatchObject({ x: 5, y: 1, z: 0 });
    expect(build().revision).toBe(level.revision);
  });

  it('should have a smart platform move from there, which is not saved either', () => {
    const position = { x: 7, y: 1, z: 3 };
    const { level, engine, contents, build, operations } = openGate(
      [{ ...IDENTITY, position }],
      createLift(4),
    );
    const { top } = contents;
    const getMode = () => (engine.getComponent(CoreComponents.TWEEN) as Tween).get(top).mode;
    const moveFrom = (start: typeof position, distance: number) => ({
      $case: 'move',
      move: { start, end: { ...start, y: start.y + distance } },
    });
    expect(getMode()).toEqual(moveFrom(position, 4));
    const next = { x: 2, y: 5, z: 2 };
    operations.updateValue(getTransforms(engine), top, { position: next });
    expect(getMode()).toEqual(moveFrom(next, 4));
    expect(build().revision).toBe(level.revision);

    mergeContents(engine, contents, level, createLift(9), { isForced: false });
    expect(getMode()).toEqual(moveFrom(next, 9));
  });

  it('should keep the numbers of its parts, and never give a new one a number that another scene gives out', () => {
    const { level, contents, operations, partOf, build } = openGate();
    const handle = [...level.parts].find(([, { name }]) => name === 'Handle')![0];
    operations.removeEntity(partOf(handle));
    operations.addChild(contents.top, 'Lamp');
    const saved = build();
    const find = ({ parts }: Level) => [...parts].find(([, { name }]) => name === 'Lamp')![0];
    expect([...saved.parts.keys()].filter(part => part !== find(saved))).toEqual(
      [...level.parts.keys()].filter(part => part !== handle),
    );
    expect(find(build())).toBe(find(saved));

    const other = openGate();
    other.operations.addChild(other.contents.top, 'Lamp');
    expect(find(other.build())).not.toBe(find(saved));
  });

  it('should be the saved one again once an edit is taken back', () => {
    const { engine, level, contents, operations, build } = openGate();
    const lamp = operations.addChild(contents.top, 'Lamp');
    expect(build().revision).not.toBe(level.revision);
    operations.removeEntity(lamp);
    getTransforms(engine).getMutable(contents.top).position = { x: 9, y: 9, z: 9 };
    expect(build().revision).toBe(level.revision);
  });

  it('should take its name from the entity at its top', () => {
    const { engine, contents, build } = openGate();
    getNames(engine).createOrReplace(contents.top, { value: 'Portal' });
    expect(build().name).toBe('Portal');
    expect(build().parts.get(TOP_PART)!.name).toBe('Portal');
  });
});
