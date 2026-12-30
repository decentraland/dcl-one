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
   * can't be read counts as one with all of them.
   */
  takeBuilt(): Promise<boolean>;
}

const isSame = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((byte, index) => byte === b[index]));

/**
 * The edits that the built scene doesn't have yet. An edit is in it once the component is saved
 * there byte for byte as the editor has it, so neither the order nor the time of the saves and the
 * builds matters.
 */
export function createPendingEdits(
  loadAsset: (src: string) => Promise<Uint8Array | null>,
): PendingEdits {
  const edits = new Map<string, { entity: Entity; component: ComponentDefinition<unknown> }>();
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
      edits.set(keyOf(entity, component.componentId), { entity, component });
    },
    get size() {
      return edits.size;
    },
    takeBuilt: async () => {
      const data = await loadAsset(BUILT_SCENE_FILE).catch(() => null);
      const pending = edits.size;
      if (!data) {
        edits.clear();
        return pending > 0;
      }
      const built = readBuilt(data);
      for (const [key, { entity, component }] of edits) {
        if (isSame(built.get(key), serialize(entity, component))) edits.delete(key);
      }
      return edits.size < pending;
    },
  };
}
