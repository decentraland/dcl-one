/**
 * Hands every datagram of `reader` to `onDatagram`, in order, until the session closes. Resolves
 * when the stream is done and rejects when it errors.
 *
 * The loop is in JS because a read that is already queued resolves in a microtask here, so one turn
 * of the event loop empties the browser's queue. Awaited from Rust, every read costs a turn of its
 * own: with wasm atomics, wasm-bindgen-futures wakes a task through `Atomics.waitAsync`. An engine
 * worker that runs its frames back to back has about one turn a frame to give.
 */
export async function readDatagrams(reader, onDatagram) {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    onDatagram(value);
  }
}
