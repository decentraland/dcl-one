import { collapseWhitespace, truncate } from './text';
import { MAX_TEXT_LENGTH, type RecordedEvent, type RecordedEventInput } from './types';

export type EventSinkOptions = {
  send: (events: RecordedEvent[]) => Promise<void>;
  now?: () => number;
  flushIntervalMs?: number;
  maxBuffered?: number;
  stopTimeoutMs?: number;
};

export type EventSink = {
  push(event: RecordedEventInput): void;
  flush(): Promise<void>;
  stop(): Promise<void>;
};

export function createEventSink({
  send,
  now = Date.now,
  flushIntervalMs = 500,
  maxBuffered = 1000,
  stopTimeoutMs = 2000,
}: EventSinkOptions): EventSink {
  let buffer: RecordedEvent[] = [];
  let inFlight: Promise<void> | null = null;
  let stopped = false;

  // A tick never queues behind a pending send: a stuck host costs one stuck promise, not one per tick.
  const timer = setInterval(() => {
    if (!inFlight) void flush();
  }, flushIntervalMs);

  function push(input: RecordedEventInput) {
    if (stopped) return;
    const event: RecordedEvent = {
      ...input,
      t: input.t ?? now(),
      text: truncate(collapseWhitespace(input.text), MAX_TEXT_LENGTH),
    };
    buffer.push(event);
    if (buffer.length > maxBuffered) buffer.splice(0, buffer.length - maxBuffered);
  }

  async function flush(): Promise<void> {
    // One send at a time: events buffer (capped) while the host is slow, then go out with the next send.
    while (inFlight) await inFlight;
    if (buffer.length === 0) return;
    const batch = buffer.sort((a, b) => a.t - b.t);
    buffer = [];
    inFlight = Promise.resolve()
      .then(() => send(batch))
      .catch(() => {
        // A failed batch is dropped, not re-queued: a host that can't take it would be retried forever.
      })
      .finally(() => {
        inFlight = null;
      });
    await inFlight;
  }

  async function stop() {
    if (stopped) return;
    clearInterval(timer);
    const finalFlush = flush();
    stopped = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      finalFlush,
      new Promise<void>(resolve => {
        timeout = setTimeout(resolve, stopTimeoutMs);
      }),
    ]);
    clearTimeout(timeout);
    buffer = [];
  }

  return { push, flush, stop };
}
