import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { CrdtMessageType } from '@dcl/ecs';
import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer';
import { readMessage } from '@dcl/ecs/dist/serialization/crdt/message';

/**
 * What the engine loads the items of the scene from. Every build writes it from the saved
 * composites before it reports its bundle.
 */
const BUILT_SCENE_FILE = 'main.crdt';

export interface PendingEdits {
  /** Notes that the component of the entity was changed, or taken off. */
  add(entity: Entity, component: ComponentDefinition<unknown>): void;
  readonly size: number;
  /**
   * Drops the edits that the built scene has, and tells whether it had any. A built scene that
   * can't be read counts as one with all of them. `isSceneSave` tells if a save of the scene
   * started the build: the second such build that lacks an edit counts as one with it.
   */
  takeBuilt(isSceneSave: boolean): Promise<boolean>;
}

type Edit = {
  entity: Entity;
  component: ComponentDefinition<unknown>;
  /** A build from a save of the scene lacked it. */
  isMissed: boolean;
};

const isSame = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((byte, index) => byte === b[index]));

/**
 * The edits that the built scene doesn't have yet. An edit is in it once the component is saved
 * there byte for byte as the editor has it, so neither the order nor the time of the saves and the
 * builds matters.
 *
 * Some edits never match, as when the scene's SDK writes the component in another way. The first
 * save that lacks an edit can be an earlier one that was reported late, but a later save has it.
 *
 * A match can also be early: the next build may write the file before it is read here, and a value
 * that is changed and put back is in a build from before both. The reload can then load a bundle
 * without the edit, until the next reload.
 */
export function createPendingEdits(
  loadAsset: (src: string) => Promise<Uint8Array | null>,
): PendingEdits {
  const edits = new Map<string, Edit>();
  const keyOf = (entity: Entity, componentId: number) => `${entity} ${componentId}`;

  const serialize = (entity: Entity, component: ComponentDefinition<unknown>) => {
    if (!component.has(entity)) return undefined;
    const buffer = new ReadWriteByteBuffer();
    component.schema.serialize(component.get(entity), buffer);
    return buffer.toBinary();
  };

  /** The values that the built scene has of the edited components. */
  const readBuilt = (data: Uint8Array) => {
    const values = new Map<string, Uint8Array>();
    const buffer = new ReadWriteByteBuffer(data);
    for (let message = readMessage(buffer); message; message = readMessage(buffer)) {
      if (message.type !== CrdtMessageType.PUT_COMPONENT) continue;
      const key = keyOf(message.entityId, message.componentId);
      if (edits.has(key)) values.set(key, message.data);
    }
    return values;
  };

  return {
    add: (entity, component) => {
      edits.set(keyOf(entity, component.componentId), { entity, component, isMissed: false });
    },
    get size() {
      return edits.size;
    },
    takeBuilt: async isSceneSave => {
      const asked = new Set(edits.values());
      const data = await loadAsset(BUILT_SCENE_FILE).catch(() => null);
      const pending = edits.size;
      if (!data) {
        edits.clear();
        return pending > 0;
      }
      const built = readBuilt(data);
      for (const [key, edit] of edits) {
        const isBuilt = isSame(built.get(key), serialize(edit.entity, edit.component));
        // One that was made while the file was read is not late yet.
        const isLate = isSceneSave && asked.has(edit);
        if (isBuilt || (isLate && edit.isMissed)) edits.delete(key);
        else edit.isMissed ||= isLate;
      }
      return edits.size < pending;
    },
  };
}
