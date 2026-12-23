export function installViewport(page, renderWorker, setActive) {
  let viewportActive = true;
  let runInBackground = false;
  let editorFrames;
  let background = false;

  function update() {
    const hidden = page.document.hidden;
    // An open editor requests frames only during a tool. Leaving restores the player's choice.
    const next = hidden && (editorFrames ?? runInBackground);
    setActive(viewportActive && !hidden, next);
    if (background !== next) {
      background = next;
      renderWorker.postMessage({ backgroundFrames: next });
    }
  }

  page.__bevySetRunInBackground = (enabled) => {
    runInBackground = enabled;
    update();
  };
  page.__bevySetViewportActive = (active, needsFrames) => {
    viewportActive = active;
    editorFrames = needsFrames;
    update();
  };
  page.document.addEventListener("visibilitychange", update);
  update();
}

// Bevy awaits one frame at a time. The tab can hide with that request already pending.
export function installRenderFrames(backgroundFps, worker = self) {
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
      }, 1000 / backgroundFps);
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
