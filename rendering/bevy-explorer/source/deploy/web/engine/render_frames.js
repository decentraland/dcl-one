const BACKGROUND_FPS = 10;
const COVERED_FPS = 5;

export function installViewport(page, renderWorker, setFpsCap, engineCommand) {
  let viewportActive = true;
  let runInBackground = false;
  let pendingOverrides = 0;
  let background = false;

  function update() {
    const hidden = page.document.hidden;
    const next = hidden && (runInBackground || pendingOverrides > 0);
    const cap = next ? BACKGROUND_FPS : COVERED_FPS;
    setFpsCap(viewportActive && !hidden ? undefined : cap);
    if (background !== next) {
      background = next;
      renderWorker.postMessage({ backgroundFrames: next });
    }
  }

  page.__bevySetRunInBackground = (enabled) => {
    runInBackground = enabled;
    update();
  };
  page.__bevySetViewportActive = (active) => {
    viewportActive = active;
    update();
  };
  page.document.addEventListener("visibilitychange", update);
  update();

  return async (line) => {
    if (!/^\s*\/?session_graphics\s+run_in_background(?:\s|$)/.test(line)) return engineCommand(line);
    // A suspended engine needs frames to apply the override, including a restore on exit.
    pendingOverrides++;
    update();
    try {
      return await engineCommand(line);
    } finally {
      pendingOverrides--;
      update();
    }
  };
}

// Bevy awaits one frame at a time. The tab can hide with that request already pending.
export function installRenderFrames(worker = self) {
  const request = worker.requestAnimationFrame.bind(worker);
  let background = false;
  let frame;
  let pending;
  let timer;

  function schedule() {
    if (!background || !pending) {
      if (timer !== undefined) worker.clearTimeout(timer);
      timer = undefined;
    } else if (timer === undefined) {
      timer = worker.setTimeout(() => {
        worker.cancelAnimationFrame(frame);
        pending(worker.performance.now());
      }, 1000 / BACKGROUND_FPS);
    }
  }

  worker.requestAnimationFrame = (draw) => {
    const finish = (time) => {
      if (pending !== finish) return;
      pending = undefined;
      if (background) schedule();
      draw(time);
    };
    frame = request(finish);
    pending = finish;
    if (background) schedule();
    return frame;
  };
  worker.addEventListener("message", ({ data }) => {
    if (typeof data?.backgroundFrames !== "boolean") return;
    background = data.backgroundFrames;
    schedule();
  });
}
