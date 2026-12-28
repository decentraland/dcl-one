import { useEffect, useRef, useState } from 'react';
import { Engine } from '@babylonjs/core/Engines/engine';
import '@babylonjs/loaders/glTF';

import { isEmoteContainer } from '../AssetPreview/emote';
import { createLocalResolver, loadModelContainer } from '../AssetBrowserPreview/gltfResolver';
import { createPreviewScene, frameCamera, isColliderMesh } from '../AssetBrowserPreview/modelScene';
import { getDataLayerInterface, saveThumbnail } from '../../redux/data-layer';
import { useAppDispatch } from '../../redux/hooks';
import { transformBase64ResourceToBinary } from '../../lib/data-layer/host/fs-utils';
import { getAssetsRelativePath } from '../../lib/logic/project-files';

type Props = {
  /** Model paths (relative to the scene folder) that have no thumbnail yet, in priority order. */
  queue: string[];
  /** The version of each model's file; a path that is not listed is at version 0. */
  versions: Readonly<Record<string, number>>;
  /** Called once per version of a path once it has been processed, successfully or not. */
  onProcessed: (path: string, success: boolean, version: number) => void;
};

/** One version of a model's file, which is what gets drawn, retried and reported. */
type Turn = { path: string; version: number; key: string };

const SIZE = 300;

// A texture the data layer never answers for would otherwise hold the queue forever.
const JOB_TIMEOUT_MS = 20_000;

// A model that fails or times out is tried again after the others: a large import keeps the data
// layer and the page busy enough for a load that would otherwise succeed to miss its deadline.
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 3_000;

// The browser takes the WebGL context away when the page opens too many of them. A new canvas gets
// a new one; a page that loses it this many times with no thumbnail drawn in between is left alone.
const MAX_CONTEXT_RECOVERIES = 3;

/** Renders models one at a time into a canvas and hands back each one as a PNG data URL. */
type ThumbnailRenderer = {
  render: (turn: Turn) => Promise<string | undefined>;
  /** Whether this model is being loaded or drawn now, rather than waiting for its turn. */
  isDrawing: (turn: Turn) => boolean;
  dispose: () => void;
};

type Job = {
  /** Set when the caller stopped waiting; the job must not touch the scene after that. */
  abandoned: boolean;
  /** Takes the job's model out of the shared scene, while it is in there. */
  detach?: () => void;
};

function extensionOf(path: string) {
  return path.split('.').pop()?.toLowerCase() ?? 'glb';
}

function detach(job: Job) {
  job.detach?.();
  job.detach = undefined;
}

function withTimeout<T>(work: Promise<T>, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`no thumbnail after ${JOB_TIMEOUT_MS}ms`));
    }, JOB_TIMEOUT_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Thumbnails are drawn by the inspector's own Babylon engine, not by the remote wearable-preview
 * frame the import dialog uses. The frame has no file resolver of its own, so Babylon's glTF loader
 * rejects every texture URI that contains `..` as invalid (`GLTFLoader._ValidateUri`), and the
 * frame then never reports back; the optimizer writes exactly such URIs when it moves textures into a
 * shared folder (`../Images/<pack>/x.png`). The viewer's resolver answers those URIs before the
 * loader validates them, and a single long-lived engine also keeps the thumbnails off the browser's
 * WebGL context cap, which one short-lived preview frame per model kept pushing against.
 */
function createThumbnailRenderer(canvas: HTMLCanvasElement): ThumbnailRenderer {
  const engine = new Engine(canvas, true, {
    preserveDrawingBuffer: true,
    stencil: false,
    loseContextOnDispose: true,
  });
  const { scene, camera } = createPreviewScene(engine);
  let chain: Promise<unknown> = Promise.resolve();
  const running = new Set<Promise<unknown>>();
  let drawingKey: string | undefined;
  let disposed = false;

  // A timed-out job keeps running in the background, and the next job may already own the scene by
  // the time it resumes: every await is followed by a staleness check before the scene is touched.
  const draw = async (path: string, job: Job): Promise<string | undefined> => {
    const isStale = () => job.abandoned || disposed;
    if (isStale()) return undefined;
    const dataLayer = getDataLayerInterface();
    if (!dataLayer) throw new Error('Data layer is not available');
    const { data } = await dataLayer.getAssetData({ path });
    if (isStale()) return undefined;
    const container = await loadModelContainer(
      scene,
      new Blob([data as BlobPart]),
      extensionOf(path),
      createLocalResolver(path),
    );
    try {
      if (isStale() || isEmoteContainer(container)) return undefined;
      container.meshes.filter(isColliderMesh).forEach(mesh => (mesh.isVisible = false));
      if (!container.meshes.some(mesh => mesh.isVisible && mesh.getTotalVertices() > 0)) {
        return undefined;
      }
      container.addAllToScene();
      job.detach = () => container.removeAllFromScene();
      container.animationGroups.forEach(group => group.stop());
      frameCamera(scene, camera);
      await scene.whenReadyAsync();
      if (isStale()) return undefined;
      scene.render();
      return canvas.toDataURL('image/png');
    } finally {
      detach(job);
      container.dispose();
    }
  };

  return {
    // Jobs share one scene, so they must never overlap: a job that is no longer wanted still runs
    // to completion before the next one starts. A timeout is the one exception: it takes the stuck
    // job's model out of the scene and marks the job abandoned, so it leaves the scene alone.
    render: ({ path, key }) => {
      const job: Job = { abandoned: false };
      const result = chain.then(() => {
        drawingKey = key;
        const drawing = draw(path, job);
        running.add(drawing);
        void drawing.catch(() => {}).finally(() => running.delete(drawing));
        return withTimeout(drawing, () => {
          job.abandoned = true;
          detach(job);
        }).finally(() => (drawingKey = undefined));
      });
      chain = result.catch(() => {});
      return result;
    },
    isDrawing: turn => drawingKey === turn.key,
    dispose: () => {
      disposed = true;
      // A job whose context was taken away may never end, so the wait for the running ones is
      // bounded; a job that resumes later finds the renderer disposed and touches nothing.
      const waited = new Promise(resolve => setTimeout(resolve, JOB_TIMEOUT_MS));
      void chain
        .then(() => Promise.race([Promise.allSettled(running), waited]))
        .finally(() => {
          scene.dispose();
          engine.dispose();
        });
    },
  };
}

/**
 * Generates thumbnails for 3D models that don't have one yet, one model at a time, in an
 * offscreen canvas. It never blocks the UI: the explorer keeps showing a placeholder icon for the
 * tile until the saved thumbnail shows up in the thumbnails list.
 *
 * A model that fails to load or draw in time goes behind the rest of the queue and is tried again,
 * `MAX_ATTEMPTS` times in all, before it is reported as processed without a thumbnail; one that
 * loads and has nothing to draw (an avatar animation, colliders only) is reported so at once. When
 * the browser takes the canvas's WebGL context away, the generator starts over on a new canvas and
 * the model being drawn, if any, has failed one try, so a model that takes the context down every
 * time is given up on like any other. When no context can be had at all, or it keeps going whatever
 * is drawn, every queued model is reported as processed at once rather than one timeout at a time.
 *
 * A model whose file is replaced while it is being drawn (a new version) is drawn again from its
 * first try, and what the drawing of the earlier file gives is dropped.
 */
export function ThumbnailGenerator({ queue, versions, onProcessed }: Props) {
  const dispatch = useAppDispatch();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<ThumbnailRenderer | null>(null);
  // The drawing of each model in hand, so a queue that drops a model and lists it again (as it
  // does each time the asset list is read again during an import) does not draw it twice.
  const drawingRef = useRef(new Map<string, Promise<string | undefined>>());
  const [unavailable, setUnavailable] = useState(false);
  // Counts the canvases used so far: each one is a new element, since a canvas that lost its
  // context never gets another.
  const [canvasGeneration, setCanvasGeneration] = useState(0);
  // The tries each queued model has failed, by turn. A count ends with its turn (`settle`), so a
  // model that is listed again after that starts from none.
  const [failures, setFailures] = useState<ReadonlyMap<string, number>>(new Map());
  const failuresRef = useRef(failures);
  failuresRef.current = failures;
  // The turns reported as processed whose model the queue still lists: they are over, so they are
  // passed over until the queue drops them. Listing one again after that is a new request.
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  // Context losses since the last thumbnail was drawn.
  const recoveriesRef = useRef(0);
  const onProcessedRef = useRef(onProcessed);
  onProcessedRef.current = onProcessed;
  const versionsRef = useRef(versions);
  versionsRef.current = versions;

  // The model that failed least goes first, so a retry never holds back one not tried yet.
  const failuresOf = (turn: Turn) => failures.get(turn.key) ?? 0;
  const turns = queue.map((path): Turn => {
    const version = versions[path] ?? 0;
    return { path, version, key: `${version}:${path}` };
  });
  const current = turns
    .filter(({ key }) => !settled.has(key))
    .reduce<
      Turn | undefined
    >((best, turn) => (best === undefined || failuresOf(turn) < failuresOf(best) ? turn : best), undefined);
  const attempt = current === undefined ? 0 : failuresOf(current);
  const currentRef = useRef(current);
  currentRef.current = current;

  /** Reports a model as processed and forgets its failed tries. */
  const settle = ({ path, version, key }: Turn, success: boolean) => {
    setFailures(previous => {
      if (!previous.has(key)) return previous;
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
    setSettled(previous => new Set(previous).add(key));
    onProcessedRef.current(path, success, version);
  };

  /** Counts a failed try: the model goes behind the queue, or is given up on after the last. */
  const fail = (turn: Turn, error: unknown) => {
    const failed = (failuresRef.current.get(turn.key) ?? 0) + 1;
    if (failed >= MAX_ATTEMPTS) {
      console.warn(`Could not generate a thumbnail for ${turn.path}:`, error);
      settle(turn, false);
    } else {
      setFailures(previous => new Map(previous).set(turn.key, failed));
    }
  };
  const handlersRef = useRef({ settle, fail });
  handlersRef.current = { settle, fail };

  useEffect(() => {
    setSettled(previous => {
      const listed = turns.map($ => $.key).filter(key => previous.has(key));
      return listed.length === previous.size ? previous : new Set(listed);
    });
  }, [queue, versions]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      rendererRef.current = createThumbnailRenderer(canvas);
    } catch (error) {
      console.error('Model thumbnails cannot be generated in this session:', error);
      setUnavailable(true);
      return;
    }
    const handleContextLost = () => {
      const renderer = rendererRef.current;
      const inHand = currentRef.current;
      // A context also goes when others on the page evict it: only a model being drawn may be the
      // cause, not one that waits for its retry.
      const wasDrawing = inHand !== undefined && !!renderer?.isDrawing(inHand);
      // The renderer ends here, not when the new canvas is committed: what its drawing still
      // answers until then is ignored, so one try never counts twice.
      rendererRef.current = null;
      renderer?.dispose();
      if (recoveriesRef.current >= MAX_CONTEXT_RECOVERIES) {
        console.error('Model thumbnails are off for this session: the WebGL context keeps going.');
        setUnavailable(true);
      } else {
        console.warn('The thumbnail canvas lost its WebGL context; starting over on a new one.');
        recoveriesRef.current++;
        if (wasDrawing) {
          handlersRef.current.fail(inHand, new Error('the WebGL context was lost'));
        }
        setCanvasGeneration(canvasGeneration + 1);
      }
    };
    canvas.addEventListener('webglcontextlost', handleContextLost, { once: true });
    return () => {
      canvas.removeEventListener('webglcontextlost', handleContextLost);
      rendererRef.current?.dispose();
      rendererRef.current = null;
      drawingRef.current.clear();
    };
  }, [canvasGeneration]);

  useEffect(() => {
    if (!current) return;
    const { settle, fail } = handlersRef.current;
    if (unavailable) {
      settle(current, false);
      return;
    }
    const renderer = rendererRef.current;
    if (!renderer) return;
    const drawings = drawingRef.current;
    let cancelled = false;

    const draw = () => {
      let drawing = drawings.get(current.key);
      if (!drawing) {
        drawing = renderer.render(current).then(thumbnail => {
          if (thumbnail) recoveriesRef.current = 0;
          // Saved even when the queue has moved on: the thumbnail is keyed by path and still valid,
          // unless the file was replaced since.
          // Its name comes from the path relative to `assets/`, as every saved thumbnail's does.
          const isLatest = (versionsRef.current[current.path] ?? 0) === current.version;
          if (thumbnail && isLatest) {
            dispatch(
              saveThumbnail({
                content: new Uint8Array(transformBase64ResourceToBinary(thumbnail)),
                path: getAssetsRelativePath(current.path),
              }),
            );
          }
          return thumbnail;
        });
        const started = drawing;
        const forget = () => {
          if (drawings.get(current.key) === started) drawings.delete(current.key);
        };
        drawing.then(forget, forget);
        drawings.set(current.key, drawing);
      }
      const isOver = () => cancelled || rendererRef.current !== renderer;
      drawing.then(
        thumbnail => {
          if (!isOver()) settle(current, !!thumbnail);
        },
        error => {
          if (!isOver()) fail(current, error);
        },
      );
    };

    // Only a retry waits, and only once no model that was not tried yet is left ahead of it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (attempt === 0) draw();
    else timer = setTimeout(draw, attempt * RETRY_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [current?.key, attempt, canvasGeneration, unavailable, dispatch]);

  return (
    <canvas
      key={canvasGeneration}
      ref={canvasRef}
      width={SIZE}
      height={SIZE}
      aria-hidden
      style={{
        position: 'fixed',
        left: -10000,
        top: 0,
        width: SIZE,
        height: SIZE,
        pointerEvents: 'none',
      }}
    />
  );
}
