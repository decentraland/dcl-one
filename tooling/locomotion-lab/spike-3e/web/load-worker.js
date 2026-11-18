// Busy worker standing in for Bevy's compute/render workers keeping cores busy.
self.onmessage = (ev) => {
  const stop = new Int32Array(ev.data.stop);
  let x = 0;
  while (Atomics.load(stop, 0) === 0) { for (let i = 0; i < 10000; i++) x += Math.sqrt(i); }
  self.postMessage({ done: x > 0 });
};
