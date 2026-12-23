import type { IEngine, TransformComponentExtended, Entity, Name } from '@dcl/ecs';
import { Engine, engine } from '@dcl/ecs';
import * as components from '@dcl/ecs/dist/components';
import type { EditorComponents } from '../components';
import { EditorComponentNames, createEditorComponents } from '../components';
import { duplicateEntities, duplicateEntity } from './duplicate-entity';

const ROOT = engine.RootEntity;

describe('duplicateEntity', () => {
  let engine: IEngine;
  let TransformComponent: TransformComponentExtended;
  let NameComponent: typeof Name;
  let Nodes: EditorComponents['Nodes'];
  let SelectionComponent: EditorComponents['Selection'];
  beforeEach(() => {
    engine = Engine();
    NameComponent = components.Name(engine);
    TransformComponent = components.Transform(engine);
    Nodes = createEditorComponents(engine).Nodes;
    Nodes.create(ROOT, { value: [{ entity: ROOT, children: [] }] });
    SelectionComponent = engine.getComponent(
      EditorComponentNames.Selection,
    ) as EditorComponents['Selection'];
  });
  it('should correctly duplicate an entity', () => {
    const original = engine.addEntity();
    TransformComponent.create(original);
    const originalChild = engine.addEntity();
    TransformComponent.create(originalChild, { parent: original, position: { x: 1, y: 1, z: 1 } });
    NameComponent.create(originalChild, { value: 'child' });
    Nodes.createOrReplace(ROOT, {
      value: [
        { entity: ROOT, children: [original, originalChild] },
        { entity: original, children: [originalChild] },
        { entity: originalChild, children: [] },
      ],
    });

    const duplicate = duplicateEntity(engine)(original);
    expect(duplicate).not.toBe(null);
    expect(duplicate).not.toBe(original);
    expect(duplicate).not.toBe(originalChild);
    expect(SelectionComponent.getOrNull(duplicate)).not.toBeNull();

    let duplicateChild: Entity | null = null;
    for (const [entity, entityTransform] of engine.getEntitiesWith(TransformComponent)) {
      if (entityTransform.parent === duplicate) {
        duplicateChild = entity;
        break;
      }
    }

    const nodesAfter = [
      { entity: ROOT, children: [original, duplicate, originalChild] },
      { entity: original, children: [originalChild] },
      { entity: originalChild, children: [] },
      { entity: duplicate, children: [duplicateChild] },
      { entity: duplicateChild, children: [] },
    ];

    expect(duplicateChild).not.toBe(null);
    expect(duplicateChild).not.toBe(original);
    expect(duplicateChild).not.toBe(originalChild);
    expect(duplicateChild).not.toBe(duplicate);
    expect(NameComponent.get(duplicateChild!).value).toBe(
      `${NameComponent.get(originalChild).value}_2`,
    );
    expect(Nodes.get(ROOT).value).toStrictEqual(nodesAfter);
  });

  describe('when several entities are duplicated together', () => {
    let first: Entity;
    let second: Entity;
    let Script: EditorComponents['Script'];
    const target = (entity: Entity) =>
      JSON.parse(Script.get(entity).value[0].layout!).params.target.value;

    beforeEach(() => {
      Script = engine.getComponent(EditorComponentNames.Script) as EditorComponents['Script'];
      first = engine.addEntity();
      second = engine.addEntity();
      TransformComponent.create(first);
      TransformComponent.create(second, { parent: first });
      const layout = JSON.stringify({ params: { target: { type: 'entity', value: second } } });
      Script.create(first, { value: [{ path: 'src/lever.ts', priority: 0, layout }] });
      Nodes.createOrReplace(ROOT, {
        value: [
          { entity: ROOT, children: [first] },
          { entity: first, children: [second] },
          { entity: second, children: [] },
        ],
      });
    });

    it('should point what one copy names at the copy of the other', () => {
      TransformComponent.createOrReplace(second);
      const [firstCopy, secondCopy] = duplicateEntities(engine)([first, second]);
      expect(target(firstCopy)).toBe(secondCopy);
      expect(target(first)).toBe(second);
    });

    it('should leave the copy of a child beside the child', () => {
      const [, childCopy] = duplicateEntities(engine)([first, second]);
      expect(TransformComponent.get(childCopy).parent).toBe(first);
    });
  });
});
