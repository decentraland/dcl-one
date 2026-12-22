// Bevy blocks the app on the render worker's next frame. A tab switch can suspend
// a callback that was already requested before the tool started.
export function installRenderFrames(backgroundFps, worker = self) {
  const delay = 1000 / backgroundFps;
  const request = worker.requestAnimationFrame.bind(worker);
  const cancel = worker.cancelAnimationFrame.bind(worker);
  const pending = new Map();
  let background = false;
  let timer;

  function schedule() {
    if (!background || !pending.size) {
      if (timer !== undefined) worker.clearTimeout(timer);
      timer = undefined;
    } else if (timer === undefined) {
      timer = worker.setTimeout(tick, delay);
    }
  }

  function tick() {
    timer = undefined;
    const now = worker.performance.now();
    for (const id of [...pending.keys()]) {
      const draw = pending.get(id);
      if (!draw) continue;
      worker.cancelAnimationFrame(id);
      draw(now);
    }
  }

  worker.requestAnimationFrame = (draw) => {
    const id = request((time) => {
      if (!pending.delete(id)) return;
      schedule();
      draw(time);
    });
    pending.set(id, draw);
    schedule();
    return id;
  };
  worker.cancelAnimationFrame = (id) => {
    cancel(id);
    pending.delete(id);
    schedule();
  };
  worker.addEventListener("message", ({ data }) => {
    if (typeof data?.backgroundFrames !== "boolean") return;
    background = data.backgroundFrames;
    schedule();
  });
}
