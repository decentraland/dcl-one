import { AsyncQueue } from '@well-known-components/pushable-channel';
import type { Entity, IEngine, Transport } from '@dcl/ecs';

import type { CrdtStreamMessage } from '../data-layer/remote-data-layer';
import type { DataLayerRpcClient } from '../data-layer/types';
import { consumeAllMessagesInto } from '../logic/consume-stream';
import { serializeCrdtMessages } from './crdt-logger';

const rollbackMarks = new WeakMap<IEngine, Set<{ pending: boolean }>>();

/** Flags the engine's next non-empty update to the data layer as a rollback. */
export function markNextUpdateAsRollback(engine: IEngine): void {
  for (const mark of rollbackMarks.get(engine) ?? []) mark.pending = true;
}

/** Withdraws a rollback flag that no update has carried. */
export function clearRollbackMark(engine: IEngine): void {
  for (const mark of rollbackMarks.get(engine) ?? []) mark.pending = false;
}

const loadingEngines = new WeakSet<IEngine>();

/** Whether what the engine reports now is the scene it gets when it connects, not an edit. */
export const isLoadingScene = (engine: IEngine): boolean => loadingEngines.has(engine);

/** `filter` leaves out the entities that this data layer doesn't hold. Returns what disconnects. */
export function connectCrdtToEngine(
  engine: IEngine,
  dataLayerStream: DataLayerRpcClient['crdtStream'],
  engineKey: string,
  filter?: (entity: Entity) => boolean,
): () => void {
  // <HERE BE DRAGONS (TRANSPORT)>
  const outgoingMessagesStream = new AsyncQueue<CrdtStreamMessage>((_, _action) => {});
  const rollbackMark = { pending: false };
  const marks = rollbackMarks.get(engine) ?? new Set();
  marks.add(rollbackMark);
  rollbackMarks.set(engine, marks);

  const transport: Transport = {
    filter({ entityId }) {
      return !outgoingMessagesStream.closed && (!filter || filter(entityId));
    },
    async send(message: Uint8Array) {
      if (outgoingMessagesStream.closed) return;
      const rollback = rollbackMark.pending && message.byteLength > 0;
      if (rollback) rollbackMark.pending = false;
      outgoingMessagesStream.enqueue(rollback ? { data: message, rollback } : { data: message });
      if (message.byteLength) {
        Array.from(serializeCrdtMessages(`${engineKey}>Datalayer`, message, engine)).forEach($ =>
          console.log($),
        );
      }
    },
  };
  Object.assign(transport, { name: `${engineKey}TransportClient` });
  engine.addTransport(transport);

  // The data layer sends the whole scene first, and after it only what changes.
  let hasScene = false;

  function onMessage(message: Uint8Array) {
    if (outgoingMessagesStream.closed) return;
    if (message.byteLength) {
      Array.from(serializeCrdtMessages(`DataLayer>${engineKey}`, message, engine)).forEach($ =>
        console.log($),
      );
    }
    transport.onmessage!(message);
    if (!hasScene) loadingEngines.add(engine);
    // Applies the message, and reports its changes, before it returns.
    void engine.update(1);
    loadingEngines.delete(engine);
    hasScene = true;
  }

  consumeAllMessagesInto(dataLayerStream(outgoingMessagesStream), onMessage).catch(e => {
    console.error(`${engineKey} consumeAllMessagesInto failed: `, e);
    disconnect();
  });

  function disconnect() {
    outgoingMessagesStream.close();
    marks.delete(rollbackMark);
  }
  return disconnect;
}
