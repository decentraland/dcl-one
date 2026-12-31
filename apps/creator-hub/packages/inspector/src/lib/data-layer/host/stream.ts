import { AsyncQueue } from '@well-known-components/pushable-channel';
import type { Entity, Transport } from '@dcl/ecs';

import { consumeAllMessagesInto } from '../../logic/consume-stream';
import type { DataLayerContext } from '../types';
import { serializeEngine } from './utils/engine';

/**
 * `captureRollback` runs the engine update that applies a message flagged as a rollback. `filter`
 * leaves out the entities that the other side has no use for.
 */
export function createStream(
  stream: AsyncIterable<{ data: Uint8Array; rollback?: boolean }>,
  ctx: Omit<DataLayerContext, 'fs'>,
  captureRollback: (update: () => void) => void,
  filter?: (entity: Entity) => boolean,
): AsyncGenerator<{ data: Uint8Array }> {
  const queue = new AsyncQueue<{ data: Uint8Array }>(_ => {});
  const engineSerialized = serializeEngine(ctx.engine, filter);

  queue.enqueue({ data: engineSerialized });

  const transport: Transport = {
    filter({ entityId }) {
      return !queue.closed && (!filter || filter(entityId));
    },
    async send(message: Uint8Array) {
      if (queue.closed) return;
      queue.enqueue({ data: message });
    },
  };
  Object.assign(transport, { name: 'DataLayerHost' });
  ctx.engine.addTransport(transport);

  function processMessage(message: Uint8Array, rollback: boolean) {
    transport.onmessage!(message);
    if (rollback) captureRollback(() => void ctx.engine.update(1));
    else void ctx.engine.update(1);
  }

  consumeAllMessagesInto(stream, processMessage).catch(err => {
    if (err instanceof Error && !err.message.includes('RPC Transport closed')) {
      console.error('Failed to consume stream from data layer ', err);
    }
    queue.close();
  });

  void ctx.engine.update(1);

  // AsyncQueue predates `Symbol.asyncDispose`, which the `AsyncGenerator` type now requires.
  // The RPC server only iterates the stream and never calls it.
  return queue as unknown as AsyncGenerator<{ data: Uint8Array }>;
}
