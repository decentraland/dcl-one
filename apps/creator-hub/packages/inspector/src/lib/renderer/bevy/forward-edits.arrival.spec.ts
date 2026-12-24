import type { Entity } from '@dcl/ecs';
import * as components from '@dcl/ecs/dist/components';

import { createStageContainer, PARKED } from '../../sdk/stage';
import { BevySceneContext } from './BevySceneContext';
import type { EngineWindow } from './console';
import { createForwardEditBridge } from './forward-edits';

const settle = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
const BOX = { mesh: { $case: 'box' as const, box: { uvs: [] } } };

type Reply = (cmd: string, args: string[]) => Promise<string> | string;

/** An editor with an engine that writes down what it is told, as `entity Component`. */
function openEditor(reply: Reply = () => '', isArmed: (() => boolean) | null = () => true) {
  const context = new BevySceneContext();
  const { engine, Transform, Name } = context;
  const sent: { cmd: string; args: string[] }[] = [];
  const onError = vi.fn();
  const bridge = createForwardEditBridge({
    context,
    engineWindow: {} as EngineWindow,
    // Without it, the first seconds count as the scene that loads.
    shouldForward: isArmed ?? undefined,
    hideCameraAttachments: () => true,
    onError,
    send: async (cmd, args) => {
      sent.push({ cmd, args });
      return reply(cmd, args);
    },
  });
  const getSets = (entity: Entity) =>
    sent
      .filter(({ cmd, args }) => cmd === 'set_component' && args[0] === String(entity))
      .map(({ args }) => ({ name: args[1], value: JSON.parse(args[2]) }));
  const update = async () => {
    await engine.update(1);
    await settle();
  };
  return {
    context,
    engine,
    Transform,
    Name,
    GltfContainer: components.GltfContainer(engine),
    MeshRenderer: components.MeshRenderer(engine),
    AudioSource: components.AudioSource(engine),
    bridge,
    sent,
    onError,
    getSets,
    update,
  };
}

describe('what is new to the engine', () => {
  it('should be sent once, whether it comes before or after the name', async () => {
    const { engine, Transform, Name, MeshRenderer, AudioSource, getSets, sent, update } =
      openEditor();
    const entity = engine.addEntity();
    Transform.create(entity, { position: { x: 1, y: 2, z: 3 } });
    MeshRenderer.create(entity, BOX);
    Name.create(entity, { value: 'Crate' });
    AudioSource.create(entity, { audioClipUrl: 'a.mp3', playing: true });
    await update();

    expect(sent.filter(({ cmd }) => cmd === 'new_entity')).toHaveLength(1);
    expect(
      getSets(entity)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['AudioSource', 'MeshCollider', 'MeshRenderer', 'Transform', 'VisibilityComponent']);
  });

  it('should not start to play in a scene that is stopped', async () => {
    const { engine, Name, AudioSource, getSets, update } = openEditor();
    const entity = engine.addEntity();
    AudioSource.create(entity, { audioClipUrl: 'a.mp3', playing: true });
    Name.create(entity, { value: 'Radio' });
    await update();
    const audio = getSets(entity).filter(({ name }) => name === 'AudioSource');
    expect(audio.map(({ value }) => value.playing)).toEqual([false]);
  });

  it('should get an edit made while it is being sent', async () => {
    const { engine, Transform, Name, getSets, update } = openEditor(async () => {
      await settle(2);
      return '';
    });
    const entity = engine.addEntity();
    Transform.create(entity, { position: { x: 1, y: 0, z: 0 } });
    Name.create(entity, { value: 'Crate' });
    await engine.update(1);
    for (let x = 2; x < 10; x++) {
      Transform.getMutable(entity).position.x = x;
      await engine.update(1);
      await settle(1);
    }
    await settle(50);
    await update();
    expect(getSets(entity).findLast(({ name }) => name === 'Transform')?.value.position.x).toBe(9);
  });

  it('should get later edits, one send for each', async () => {
    const { engine, Transform, Name, getSets, sent, update } = openEditor();
    const entity = engine.addEntity();
    Transform.create(entity);
    Name.create(entity, { value: 'Crate' });
    await update();
    sent.length = 0;
    Transform.getMutable(entity).position.x = 5;
    await update();
    expect(getSets(entity).map(({ name }) => name)).toEqual(['Transform']);
  });

  it('should not be more at once than the engine can answer', async () => {
    let waiting = 0;
    let most = 0;
    const { engine, Name, sent, update } = openEditor(async cmd => {
      if (cmd !== 'new_entity') return '';
      most = Math.max(most, ++waiting);
      await settle(1);
      waiting--;
      return '';
    });
    for (let i = 0; i < 1200; i++) Name.create(engine.addEntity(), { value: `Crate ${i}` });
    await update();
    await vi.waitFor(() =>
      expect(sent.filter(({ cmd }) => cmd === 'new_entity')).toHaveLength(1200),
    );
    expect(most).toBeLessThanOrEqual(250);
  });

  it('should be sent as it is without a name, as the player is', async () => {
    const { engine, Transform, getSets, sent, update } = openEditor();
    Transform.createOrReplace(engine.PlayerEntity, { position: { x: 1, y: 0, z: 0 } });
    await update();
    expect(getSets(engine.PlayerEntity).map(({ name }) => name)).toEqual(['Transform']);
    expect(sent.some(({ cmd }) => cmd === 'new_entity')).toBe(false);
  });
});

describe('what is taken back while the engine is behind', () => {
  /** An editor whose engine doesn't answer `held` until it is let go. */
  function openSlowEditor(held: string) {
    const answers: (() => void)[] = [];
    const editor = openEditor(cmd =>
      cmd === held ? new Promise(resolve => answers.push(() => resolve('["a.glb","b.glb"]'))) : '',
    );
    const letGo = async () => {
      while (answers.length) {
        answers.splice(0).forEach(answer => answer());
        await settle();
      }
    };
    return { ...editor, letGo };
  }

  it('should not put back a model whose edits were still waiting when it was removed', async () => {
    const { engine, Name, GltfContainer, MeshRenderer, getSets, update, letGo } =
      openSlowEditor('scene_content');
    const entity = engine.addEntity();
    Name.create(entity, { value: 'Crate' });
    await update();
    GltfContainer.create(entity, { src: 'a.glb' });
    await update();
    GltfContainer.getMutable(entity).src = 'b.glb';
    MeshRenderer.create(entity, BOX);
    await update();
    GltfContainer.deleteFrom(entity);
    MeshRenderer.deleteFrom(entity);
    await update();
    await letGo();
    expect(getSets(entity).map(({ name }) => name)).not.toContain('GltfContainer');
    expect(getSets(entity).map(({ name }) => name)).not.toContain('MeshRenderer');
  });

  it('should get the model that is set again after that', async () => {
    const { engine, Name, GltfContainer, getSets, update, letGo } = openSlowEditor('scene_content');
    const entity = engine.addEntity();
    Name.create(entity, { value: 'Crate' });
    GltfContainer.create(entity, { src: 'a.glb' });
    await update();
    GltfContainer.deleteFrom(entity);
    await update();
    GltfContainer.create(entity, { src: 'b.glb' });
    await update();
    await letGo();
    const models = getSets(entity).filter(({ name }) => name === 'GltfContainer');
    expect(models.map(({ value }) => value.src)).toEqual(['b.glb']);
  });

  it('should not make an entity that was deleted while it waited for its turn', async () => {
    const { engine, Name, Transform, sent, update, letGo } = openSlowEditor('new_entity');
    const entities = Array.from({ length: 300 }, () => engine.addEntity());
    for (const entity of entities) {
      Name.create(entity, { value: `Crate ${entity}` });
      Transform.create(entity);
    }
    await update();
    for (const entity of entities) engine.removeEntity(entity);
    await update();
    sent.length = 0;
    await letGo();
    expect(sent).toEqual([]);
  });
});

describe('what follows the player', () => {
  it('should be hidden before it has anything to draw, and never shown', async () => {
    const { engine, Transform, Name, MeshRenderer, getSets, update } = openEditor();
    // The one that hangs on the camera comes last, as an undo or a paste may order them.
    const [lamp, handle] = [engine.addEntity(), engine.addEntity()];
    MeshRenderer.create(lamp, BOX);
    Transform.create(lamp, { parent: handle });
    Name.create(lamp, { value: 'Lamp' });
    Name.create(handle, { value: 'Handle' });
    Transform.create(handle, { parent: engine.CameraEntity });
    await update();
    for (const entity of [lamp, handle]) {
      const [first, ...others] = getSets(entity);
      expect(first).toEqual({ name: 'VisibilityComponent', value: { visible: false } });
      expect(others.map(({ name }) => name)).not.toContain('VisibilityComponent');
    }
  });

  it('should be looked for once for changes that come together', async () => {
    const { engine, Transform, Name, update } = openEditor();
    const search = vi.spyOn(engine, 'getEntitiesWith');
    for (let i = 0; i < 50; i++) {
      const entity = engine.addEntity();
      Transform.create(entity);
      Name.create(entity, { value: `Crate ${i}` });
    }
    await update();
    expect(search.mock.calls.filter(([component]) => component === Transform)).toHaveLength(1);
  });

  it('should not be looked for once disconnected, not even for a change just before', async () => {
    const { context, engine, Transform, Name, bridge, sent, update } = openEditor();
    const search = vi.spyOn(engine, 'getEntitiesWith');
    context.onChange(() => bridge.disconnect());
    const entity = engine.addEntity();
    Name.create(entity, { value: 'Lamp' });
    Transform.create(entity, { parent: engine.CameraEntity });
    await update();
    expect(search).not.toHaveBeenCalled();
    expect(sent.filter(({ cmd }) => cmd !== 'scene_stats')).toEqual([]);
  });
});

describe('a model whose file is written while another waits for the list of files', () => {
  it('should be set with the first list read after it, and only once', async () => {
    const disk = ['a.glb'];
    const answers: (() => void)[] = [];
    const { engine, Name, GltfContainer, sent, getSets, update } = openEditor(cmd => {
      if (cmd !== 'scene_content') return '';
      const list = JSON.stringify(disk);
      return new Promise(resolve => answers.push(() => resolve(list)));
    });
    const add = async (src: string) => {
      const entity = engine.addEntity();
      GltfContainer.create(entity, { src });
      Name.create(entity, { value: src });
      await update();
      return entity;
    };
    await add('a.glb');
    disk.push('b.glb');
    const second = await add('b.glb');
    const isSet = () => getSets(second).some(({ name }) => name === 'GltfContainer');

    answers.shift()?.();
    await settle();
    expect(isSet()).toBe(false);
    answers.shift()?.();
    await settle();
    expect(isSet()).toBe(true);
    expect(sent.filter(({ cmd }) => cmd === 'scene_content')).toHaveLength(2);
    expect(sent.some(({ cmd }) => cmd === 'delete_component')).toBe(false);
  });
});

describe('opening a blueprint with models', () => {
  const FILES = JSON.stringify(['a.glb', 'other.glb', 'bar 2 3m.glb']);

  /** An editor with a blueprint of `count` models, and what `/model_ready` answers. */
  function openBlueprint(count: number, modelReady: Reply, src = 'a.glb') {
    let silent: string | undefined;
    const editor = openEditor((cmd, args) => {
      if (cmd === silent) return new Promise(() => {});
      if (cmd === 'scene_content') return FILES;
      return cmd === 'model_ready' ? modelReady(cmd, args) : '';
    });
    const { engine, Name, Transform, GltfContainer, bridge, sent, update } = editor;
    const { generateEntity } = createStageContainer(() => {});
    const add = (parent?: Entity, model?: string) => {
      const entity = generateEntity();
      engine.entityContainer.updateUsedEntity(entity);
      Name.create(entity, { value: `Part ${entity}` });
      Transform.create(entity, { parent });
      if (model) GltfContainer.create(entity, { src: model });
      return entity;
    };
    const top = add();
    const parts = Array.from({ length: count }, () => add(top, src));
    const isShown = vi.fn();
    const show = async () => {
      await update();
      const shown = bridge.showStage(top).then(isShown);
      await settle();
      return shown;
    };
    const getAsked = () =>
      sent.filter(({ cmd }) => cmd === 'model_ready').map(({ args }) => Number(args[0]));
    return {
      ...editor,
      add,
      parts,
      isShown,
      show,
      getAsked,
      silence: (cmd: string) => void (silent = cmd),
    };
  }

  it('should have the place out of view before any part, however many there are', async () => {
    const { parts, sent, update } = openBlueprint(600, () => '');
    await update();
    await vi.waitFor(() =>
      expect(sent.filter(({ cmd }) => cmd === 'new_entity')).toHaveLength(parts.length + 2),
    );
    const made = sent.filter(({ cmd }) => cmd === 'new_entity');
    expect(made[0].args).toContain(String(PARKED));
  });

  it('should make the parts of one that was open before the editor sends anything', async () => {
    vi.useFakeTimers();
    try {
      const context = openEditor(() => '', null);
      const { generateEntity } = createStageContainer(() => {});
      const entity = generateEntity();
      context.engine.entityContainer.updateUsedEntity(entity);
      context.Name.create(entity, { value: 'Gate' });
      const house = context.engine.addEntity();
      context.Name.create(house, { value: 'House' });
      void context.engine.update(1);
      await vi.advanceTimersByTimeAsync(10_000);
      const made = context.sent.filter(({ cmd }) => cmd === 'new_entity');
      expect(made.some(({ args }) => args.includes(String(entity)))).toBe(true);
      expect(made.some(({ args }) => args.includes(String(house)))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should take until the engine shows them all', async () => {
    const answers: (() => void)[] = [];
    const { parts, isShown, show, getAsked } = openBlueprint(
      2,
      () => new Promise(resolve => answers.push(() => resolve('shown a.glb'))),
    );
    void show();
    await settle(20);
    expect(getAsked().sort()).toEqual([...parts].sort());
    answers.pop()?.();
    await settle();
    expect(isShown).not.toHaveBeenCalled();
    answers.pop()?.();
    await settle();
    expect(isShown).toHaveBeenCalled();
  });

  it('should not ask about more at once than the engine takes', async () => {
    let waiting = 0;
    let most = 0;
    const { isShown, show, getAsked } = openBlueprint(100, async () => {
      most = Math.max(most, ++waiting);
      await settle(1);
      waiting--;
      return 'shown a.glb';
    });
    await show();
    expect(isShown).toHaveBeenCalled();
    expect(getAsked()).toHaveLength(100);
    expect(most).toBeLessThanOrEqual(48);
  });

  it('should not wait for one that can’t be loaded', async () => {
    const { isShown, show } = openBlueprint(3, () => Promise.reject(new Error('could not load')));
    await show();
    expect(isShown).toHaveBeenCalled();
  });

  it('should not wait for one whose file is missing', async () => {
    const { bridge, isShown, show, getAsked } = openBlueprint(3, () => '', 'gone.glb');
    await show();
    expect(isShown).toHaveBeenCalled();
    expect(getAsked()).toEqual([]);
    bridge.disconnect();
  });

  it('should not wait for the models of another one, or of the scene', async () => {
    const { add, parts, engine, Name, GltfContainer, show, getAsked } = openBlueprint(1, () => '');
    add(add(), 'other.glb');
    const house = engine.addEntity();
    Name.create(house, { value: 'House' });
    GltfContainer.create(house, { src: 'other.glb' });
    await show();
    expect(getAsked()).toEqual(parts);
  });

  it('should ask for a file whose name has spaces as one word', async () => {
    const { sent, show } = openBlueprint(1, () => '', 'Bar 2 3M.glb');
    await show();
    const [asked] = sent.filter(({ cmd }) => cmd === 'model_ready');
    expect(asked.args[1]).toBe('"Bar 2 3M.glb"');
  });

  it.each(['model_ready', 'set_component'])(
    'should not take longer than its limit when the engine never answers %s',
    async silent => {
      const { isShown, show, silence } = openBlueprint(1, () => '');
      silence(silent);
      vi.useFakeTimers();
      try {
        void show();
        await vi.advanceTimersByTimeAsync(4900);
        expect(isShown).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(isShown).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
