// Preloaded into harness runs (NODE_OPTIONS=--import): the movement scene's `LOCO {...}` console lines are collected in
// globalThis.__loco (when it is an array) instead of printed, so the harness outputs stay comparable.
const log = console.log;
console.log = (...a) => {
  if (typeof a[0] === 'string' && a[0].startsWith('LOCO ')) { if (Array.isArray(globalThis.__loco)) globalThis.__loco.push(a[0]); return; }
  log(...a);
};
