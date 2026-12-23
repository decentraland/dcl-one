import { beforeEach, describe, expect, it } from 'vitest';
import { Engine, Schemas, components, type Entity, type IEngine } from '@dcl/ecs';
import { clone } from '../src/clone';
import { createComponents, type Script } from '../src/definitions';
import { mapEntityReferences, readMethodInputs } from '../src/references';

const scriptWith = (params: unknown, actions?: unknown): Script => ({
  value: [
    { path: 'src/door.ts', priority: 0, layout: JSON.stringify({ params, actions }) },
  ],
});
const paramsOf = (script: Pick<Script, 'value'>) => JSON.parse(script.value[0].layout!).params;

describe('entity references', () => {
  let engine: IEngine;
  let packs: ReturnType<typeof createComponents>;
  const map = (entity: Entity) => ({ 512: 900, 513: 901 })[entity as number];

  beforeEach(() => {
    engine = Engine();
    packs = createComponents(engine);
  });

  describe('when a core component names an entity', () => {
    it('should map the target of a billboard and leave one outside the group', () => {
      const Billboard = components.Billboard(engine);
      expect(mapEntityReferences(Billboard, { targetEntity: 512 }, map)).toEqual({
        targetEntity: 900,
      });
      expect(mapEntityReferences(Billboard, { targetEntity: 700 }, map)).toEqual({
        targetEntity: 700,
      });
    });

    it('should map the video player of a texture nested in a material', () => {
      const material = (videoPlayerEntity: number) => ({
        material: {
          $case: 'pbr' as const,
          pbr: {
            texture: {
              tex: { $case: 'videoTexture' as const, videoTexture: { videoPlayerEntity } },
            },
          },
        },
      });
      expect(mapEntityReferences(components.Material(engine), material(513), map)).toEqual(
        material(901),
      );
    });

    it('should map the parent and the neighbour of a UI element', () => {
      const UiTransform = components.UiTransform(engine);
      const value = { ...UiTransform.schema.create(), parent: 512, rightOf: 513, width: 512 };
      const mapped = mapEntityReferences(UiTransform, value, map);
      expect(mapped).toMatchObject({ parent: 900, rightOf: 901, width: 512 });
    });
  });

  describe('when a custom component declares its fields as entities', () => {
    it('should map them whatever their names are, and no plain number', () => {
      const Patrol = engine.defineComponent('game::Patrol', {
        leader: Schemas.Entity,
        speed: Schemas.Int,
        stops: Schemas.Array(Schemas.Map({ at: Schemas.Optional(Schemas.Entity) })),
      });
      const value = { leader: 512 as Entity, speed: 512, stops: [{ at: 513 as Entity }] };
      expect(mapEntityReferences(Patrol, value, map)).toEqual({
        leader: 900,
        speed: 512,
        stops: [{ at: 901 }],
      });
    });
  });

  describe('when a script input holds entities', () => {
    it('should map every input of that type, also inside groups and lists', () => {
      const script = scriptWith({
        target: { type: 'entity', value: 512 },
        count: { type: 'number', value: 512 },
        onOpen: { type: 'action', value: { entity: 513, action: 'Open' } },
        crew: {
          type: 'array',
          value: [{ who: 512, age: 512 }],
          item: {
            type: 'object',
            value: {},
            fields: { who: { type: 'entity', value: 0 }, age: { type: 'number', value: 0 } },
          },
        },
      });
      const params = paramsOf(mapEntityReferences(packs.Script, script, map));
      expect(params.target.value).toBe(900);
      expect(params.count.value).toBe(512);
      expect(params.onOpen.value).toEqual({ entity: 901, action: 'Open' });
      expect(params.crew.value).toEqual([{ who: 900, age: 512 }]);
    });

    it('should give the same value back when nothing is mapped', () => {
      const script = scriptWith({ target: { type: 'entity', value: 700 } });
      expect(mapEntityReferences(packs.Script, script, map)).toBe(script);
    });
  });

  describe('when an action calls a method of a script', () => {
    it('should map the arguments that the method declares as entities', () => {
      packs.Script.create(
        engine.addEntity(),
        scriptWith({}, [
          {
            methodName: 'follow',
            params: { who: { type: 'entity', value: 0 }, for: { type: 'number', value: 0 } },
          },
        ]),
      );
      const jsonPayload = (who: number) =>
        JSON.stringify({
          scriptPath: 'src/door.ts',
          methodName: 'follow',
          params: { who, for: 512 },
        });
      const actions = (who: number) => ({
        id: 1,
        value: [{ name: 'Follow', type: 'call_script_method', jsonPayload: jsonPayload(who) }],
      });
      expect(
        mapEntityReferences(packs.Actions, actions(512), map, readMethodInputs(engine)),
      ).toEqual(actions(900));
    });
  });

  describe('when a group is cloned', () => {
    it('should point the copies at each other and at whatever is outside the group', () => {
      const Transform = components.Transform(engine);
      const Billboard = components.Billboard(engine);
      const [outside, door, handle] = [engine.addEntity(), engine.addEntity(), engine.addEntity()];
      Transform.create(outside);
      Transform.create(door, { parent: outside });
      Transform.create(handle, { parent: door });
      Billboard.create(handle, { targetEntity: outside });
      packs.Script.create(door, scriptWith({ handle: { type: 'entity', value: handle } }));

      const { entities, cloned } = clone(door, engine, Transform, packs.Triggers);

      const copy = entities.get(handle)!;
      expect(paramsOf(packs.Script.get(cloned) as Script).handle.value).toBe(copy);
      expect(paramsOf(packs.Script.get(door) as Script).handle.value).toBe(handle);
      expect(Transform.get(copy).parent).toBe(cloned);
      expect(Transform.get(cloned).parent).toBe(outside);
      expect(Billboard.get(copy).targetEntity).toBe(outside);
    });
  });
});
