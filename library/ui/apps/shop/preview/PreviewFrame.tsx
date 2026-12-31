// The Shop's avatars in the wearable-preview iframe, the page decentraland.org's Shop and Sites' creators preview also
// embed, or in the Bevy avatar preview Sites serves at /avatar-preview/, which speaks the same protocol. Its options
// travel in the URL it mounts with, and later changes as `update` messages (the @dcl/schemas preview protocol), so a
// change of view or of items reloads the scene in place instead of the iframe.

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import styles from "./PreviewFrame.module.css";

const MAINNET_PREVIEW = "https://wearable-preview.decentraland.org";
const TESTNET_PREVIEW = "https://wearable-preview.decentraland.zone";

export type PreviewRendererName = "unity" | "babylon" | "bevy";

export type PreviewFrameOptions = {
  urns: string[];
  /** Item definitions sent whole, for what the preview cannot name: a published emote (lib/emoteBase64). */
  base64s?: string[];
  profile?: string;
  bodyShape?: string;
  skin?: string;
  hair?: string;
  eyes?: string;
  type?: "avatar" | "wearable";
  emote?: string;
  disableBackground?: boolean;
  disableDefaultEmotes?: boolean;
  disableFadeEffect?: boolean;
  /** The preview shows no loading spinner while it starts (Unity reads it from the mount URL only). */
  disableLoader?: boolean;
  /** The avatar stays facing the camera instead of turning slowly. */
  disableAutoRotate?: boolean;
  /** The camera's distance, as a percentage of the framed view (Bevy and Babylon). */
  zoom?: number;
  /**
   * Keeps the camera where `offsetY` and `zoomScale` put it instead of fitting it to each outfit (Babylon); aims it from
   * the avatar's feet instead of its middle (Bevy).
   */
  disableAutoCenter?: boolean;
  /** Moves the model up (positive) or down, in scene units (Babylon); raises the camera's aim, in metres (Bevy). */
  offsetY?: number;
  /** Scales the framed view about its centre: under 1 draws the model smaller (Babylon and Bevy). */
  zoomScale?: number;
  /** `off`: no floor shadow under the avatar (Bevy). */
  shadow?: "off";
  /** `off`: no glow around the avatar's feet (Bevy). */
  glow?: "off";
  /** The wheel does not zoom (Bevy). */
  lockRadius?: boolean;
  /** `false`: a right drag does not pan the camera (Bevy). */
  panning?: boolean;
  wheelZoom?: number;
  wheelStart?: number;
  /** Hides the renderer's own controls (Unity's and Bevy's view switcher, emote and sound buttons); Babylon draws none. */
  hideControls?: boolean;
  unity?: boolean;
  /**
   * The Bevy avatar preview (rendering/avatar-preview), from this site's /avatar-preview/ in place of wearable-preview.
   * It reads the same options, Unity's mode among them; this one only picks the page and is not sent.
   */
  bevy?: boolean;
  /** Unity's mode: `marketplace` for an item on an avatar, `builder` for a mannequin dressed in a set of items. */
  unityMode?: "marketplace" | "builder";
};

// The option each prop travels as in the URL, where its name differs (decentraland-ui2's WearablePreview).
const PARAM_NAMES: Record<string, string> = { urns: "urn", base64s: "base64", unityMode: "mode" };

/**
 * How long Bevy or Unity may go without drawing or failing before the page gives way to the next renderer, or to its
 * still image: Unity that cannot read its config shows the error on its own canvas and tells the page nothing. The
 * three.js preview it replaced allowed a load the same 45 seconds.
 */
export const UNITY_LOAD_TIMEOUT_MS = 45_000;

const onTestnet = (urns: string[]) => urns.some((urn) => /^urn:decentraland:(amoy|sepolia|mumbai|goerli):/i.test(urn));

/** The preview that resolves these items: a testnet item is only on the testnet peers the .zone preview reads. */
export function previewBase(urns: string[]): string {
  return onTestnet(urns) ? TESTNET_PREVIEW : MAINNET_PREVIEW;
}

/** The Bevy avatar preview, from the site serving this page (Sites, through the gateway's /avatar-preview route). */
export function bevyPreviewBase(): string {
  return `${window.location.origin}/avatar-preview`;
}

/** The page these options mount: Bevy's when asked for, otherwise the wearable-preview that resolves their items. */
function baseFor(options: PreviewFrameOptions): string {
  return options.bevy === true ? bevyPreviewBase() : previewBase(options.urns);
}

export function previewUrl(base: string, options: PreviewFrameOptions): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options)) {
    if (key === "bevy" || value === undefined || value === null || value === "") continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(PARAM_NAMES[key] ?? key, String(item));
  }
  // Testnet items on testnet peers: the .zone wearable-preview, or the Bevy page told so.
  if (base === TESTNET_PREVIEW || (base !== MAINNET_PREVIEW && onTestnet(options.urns))) params.set("env", "dev");
  return `${base}/?${params}`;
}

// The renderer and its mode are picked once, from the mount URL; a different one mounts again. An update never carries
// them: Unity has no mapping for `unity` there, and logs each one it is sent.
const RENDERER_KEYS = ["unity", "bevy", "unityMode"] as const;

/**
 * Whether the mounted preview answers every reload, a superseded one included, so that its scenes go one at a time.
 * Unity does. So does Bevy: each update starts a reload of its own and none is called off, so the engine's `load` for an
 * earlier scene can come after a later one was sent. Babylon drops the superseded answer itself.
 */
const answersEveryReload = (options: PreviewFrameOptions) => options.unity === true || options.bevy === true;

// The options Unity applies from an update (wearable-preview@6f1e470 src/lib/unity/messages.ts: PROPERTY_METHOD_MAP and
// SPECIAL_PROPERTIES). Any other, `disableFadeEffect` among them, reaches Unity only through the mount URL: sent in an
// update it is logged as unmapped, and a change to it mounts again.
const UNITY_UPDATE_KEYS = new Set(["urns", "base64s", "profile", "bodyShape", "skin", "hair", "eyes", "type", "emote", "disableBackground", "disableDefaultEmotes", "wheelZoom", "wheelStart"]);

type Mount = { n: number; base: string; src: string; options: PreviewFrameOptions; serialized: string };

function mountWith(n: number, options: PreviewFrameOptions): Mount {
  const base = baseFor(options);
  return { n, base, src: previewUrl(base, options), options, serialized: JSON.stringify(options) };
}

const isSet = (value: unknown) => value !== undefined && value !== null && value !== "";

/**
 * Whether these options can reach the mounted preview as an update, or need a new mount: another preview origin, another
 * renderer, or, under Unity, an option it holds that they leave unset. Unity applies an update key by key and skips an
 * unset one, so the option would keep its old value there (Babylon takes the update whole).
 */
function needsMount(mount: Mount, held: ReadonlySet<string>, options: PreviewFrameOptions): boolean {
  if (baseFor(options) !== mount.base || onTestnet(options.urns) !== onTestnet(mount.options.urns)) return true;
  if (RENDERER_KEYS.some((key) => options[key] !== mount.options[key])) return true;
  if (mount.options.unity !== true) return false;
  const value = (from: PreviewFrameOptions, key: string) => (isSet(from[key as keyof PreviewFrameOptions]) ? JSON.stringify(from[key as keyof PreviewFrameOptions]) : undefined);
  const mountOnly = new Set([...Object.keys(mount.options), ...Object.keys(options)].filter((key) => !UNITY_UPDATE_KEYS.has(key) && !(RENDERER_KEYS as readonly string[]).includes(key)));
  if ([...mountOnly].some((key) => value(options, key) !== value(mount.options, key))) return true;
  return [...held].some((key) => !isSet(options[key as keyof PreviewFrameOptions]));
}

function setKeys(options: PreviewFrameOptions): Set<string> {
  return new Set(Object.entries(options).flatMap(([key, value]) => (isSet(value) ? [key] : [])));
}

/**
 * The update for these options. Babylon lays an update over the mount URL's options, so a key the URL set and these
 * options leave unset goes as an own property holding undefined (postMessage keeps it): left out, the URL's value would
 * come back. Bevy also lays each update whole over the URL's options (preview.js: `state.overrides`); every key it
 * holds goes that way, a superset of the URL's keys. Unity skips such a key, which needsMount has already ruled out.
 */
function updateFor(mount: Mount, held: ReadonlySet<string>, options: PreviewFrameOptions): Record<string, unknown> {
  const update: Record<string, unknown> = {};
  for (const key of mount.options.bevy === true ? held : setKeys(mount.options)) update[key] = undefined;
  Object.assign(update, options);
  for (const key of RENDERER_KEYS) delete update[key];
  if (mount.options.unity === true) for (const key of Object.keys(update)) if (!UNITY_UPDATE_KEYS.has(key)) delete update[key];
  return update;
}

/**
 * How long an update under Unity (or Bevy, answersEveryReload) waits for the answer to the scene before it. Unity
 * answers every reload with a `load`, a superseded one included (Babylon drops those itself), so it is sent one scene at a
 * time to tell which scene an answer is for. A slow scene should not hold the next one for long: past this the next one mounts a fresh iframe instead, whose
 * answers cannot be confused with the retired one's. (A change only to the camera reloads nothing and gets no answer, so
 * the change after it mounts again too; the Shop makes none.)
 */
export const UNITY_ANSWER_WAIT_MS = 3_000;

/**
 * What one mounted iframe has said and been told. A new mount starts a new one, so the retired iframe's are dropped.
 * `awaiting`: the options of the scene Unity is drawing and has not answered for, sent at `sentAt`. `engineUp`: the Bevy
 * page posted `started` before its first answer, so its engine can render.
 */
type Live = { n: number; ready: boolean; answered: boolean; engineUp: boolean; delivered: string; held: Set<string>; awaiting: string | null; sentAt: number };

const liveFor = (n: number, serialized: string, options: PreviewFrameOptions): Live => ({
  n,
  ready: false,
  answered: false,
  engineUp: false,
  delivered: serialized,
  held: setKeys(options),
  awaiting: serialized,
  sentAt: performance.now(),
});

// A product change remounts the purchase UI. A card can pass its exact scene
// to the detail while loading. Only finished frames can switch products.
// A renderer without suspension support gets only the short product handoff.
const HANDOFF_MS = 500;
const CATALOG_MS = 15_000;
const MAX_SCENES_PER_FRAME = 8;

type CardLoad = { ended?: boolean; live: Live; drawn: boolean; canPark: boolean };

type Parked = {
  card?: CardLoad;
  node: HTMLIFrameElement;
  mount: Mount;
  held: Set<string>;
  account: string | null;
  scenes: number;
  deadline: number;
  timer: number;
};
type Handoff = { catalog: boolean; host: RefObject<HTMLDivElement | null>; parked?: Parked };
const DetailFrame = createContext<RefObject<Handoff> | null>(null);

function discardParked(stash: Handoff) {
  if (!stash.parked) return;
  window.clearTimeout(stash.parked.timer);
  stash.parked.node.remove();
  stash.parked = undefined;
}

export function ItemPreviewSession({ children, account }: { children: ReactNode; account?: string | null }) {
  if (useContext(DetailFrame)) return <>{children}</>;
  return <SessionHost account={account}>{children}</SessionHost>;
}

function SessionHost({ children, account }: { children: ReactNode; account: string | null | undefined }) {
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<Handoff>({ host, catalog: account !== undefined });
  useLayoutEffect(() => {
    const stash = session.current;
    if (account !== undefined && stash.parked && stash.parked.account !== account) discardParked(stash);
  }, [account]);
  useLayoutEffect(() => {
    const stash = session.current;
    const discard = () => discardParked(stash);
    const check = () => {
      if (document.hidden) discard();
    };
    // A renderer that loses its device while parked reports the failure only once.
    const onMessage = (event: MessageEvent) => {
      const parked = stash.parked;
      if (!parked || event.source !== parked.node.contentWindow || event.origin !== new URL(parked.mount.base).origin) return;
      if (event.data?.type === "error") return discard();
      // A card can finish between its removal and the detail committing its slot.
      if (!parked.card) return;
      const { live } = parked.card;
      if (event.data?.type === "emote_event" && event.data.payload?.type === "animation_end") parked.card.ended = true;
      if (event.data?.type === "ready") live.ready = true;
      if (event.data?.type === "started") live.engineUp = true;
      if (event.data?.type === "load") {
        live.answered = true;
        live.awaiting = null;
        parked.card.drawn = true;
        parked.card.canPark = event.data.payload?.canPark === true;
      }
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", discard);
    window.addEventListener("message", onMessage);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", discard);
      window.removeEventListener("message", onMessage);
      discard();
    };
  }, []);
  return (
    <DetailFrame.Provider value={session}>
      <div ref={host} className={styles.parking} inert aria-hidden="true" />
      {children}
    </DetailFrame.Provider>
  );
}

type Props = {
  card?: boolean;
  detailAccount?: string | null;
  options: PreviewFrameOptions;
  /** Each change after the first plays the emote again, through the preview's controller. */
  replay?: number;
  /**
   * How long a mount may go without its first `load` or `error` before it counts as failed. The preview does not always
   * say: Unity whose config cannot be read shows the error on its own canvas and posts nothing. Only the mount's first
   * answer is timed, not the reload an update starts, and only while the page is visible: a hidden tab runs no animation
   * frames, so the preview cannot draw there.
   */
  loadTimeoutMs?: number;
  onLoad: (renderer: PreviewRendererName | undefined) => void;
  /**
   * The mount failed, or a scene it was sent did. `{ contentError: true }`: the Bevy page said its engine was up
   * (`started`) and this error, not marked `fatal`, is its first answer, so the renderer works and the first scene's
   * content could not be drawn (a model that fails to load, a profile lookup that fails). `{ drawn: true }`: this iframe
   * had answered before (drew a scene), so the error is about a later scene, not about booting; with `fatal: true` the
   * page said its renderer has stopped (an engine panic, a lost GPU device) and draws nothing more. No second argument
   * otherwise: an error with no `started` before it or marked `fatal` before any answer (a failed start), the load
   * timeout.
   */
  onError: (message: string, detail?: { contentError?: true; drawn?: true; fatal?: true }) => void;
  /**
   * The frame put a fresh iframe in place of its own: for a change an update cannot carry, a Unity scene that answered too
   * late, or Unity booting again. Nothing is drawn in it yet, whatever the options.
   */
  onReplaced?: () => void;
  /**
   * Ambient playback, as decentraland.org's home page promo tiles run it (shop@32377959 LivePromo's PreviewTuning): once a
   * scene has drawn its sound is off, and its emote plays again each time it ends, through the preview's controller.
   */
  ambient?: boolean;
  /**
   * Keeps the iframe invisible (and still drawing: transparent, not hidden, so the browser doesn't throttle it), for a
   * stage that shows nothing until the scene has drawn. Clearing it fades the scene in.
   */
  concealed?: boolean;
  /**
   * The frame shows an avatar for the eye only: it takes no Tab stop and is hidden from assistive technology, while a
   * pointer can still turn the avatar. Focus a click or a drag gives the frame goes back to the page when the pointer is
   * released. While concealed it takes no pointer, so a press on the picture under it does nothing.
   */
  decorative?: boolean;
};

export default function PreviewFrame({ card = false, detailAccount, options, replay = 0, loadTimeoutMs, onLoad, onError, onReplaced, ambient = false, concealed = false, decorative = false }: Props) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const slot = useRef<HTMLDivElement>(null);
  const session = useContext(DetailFrame);
  // Moving an iframe with appendChild would restart its browsing context.
  const handoff = options.bevy && detailAccount !== undefined && typeof Element !== "undefined" && typeof Element.prototype.moveBefore === "function"
    ? session
    : null;
  const drawn = useRef(false);
  const canPark = useRef(false);
  const serialized = JSON.stringify(options);
  // The iframe keeps the URL it mounted with: a new `src` reloads the whole preview, not only its scene. It mounts again
  // only for a change an update cannot carry (needsMount).
  const [mount, setMount] = useState(() => mountWith(0, options));
  const origin = new URL(mount.base).origin;
  // `held`: the options a Unity or Bevy preview holds a value for, the mount URL's plus every one an update has set since.
  const live = useRef<Live>(liveFor(0, serialized, options));
  // The options the page shows now: an answer counts only for them.
  const latest = useRef(serialized);
  latest.current = serialized;
  const latestOptions = useRef(options);
  latestOptions.current = options;
  const callbacks = useRef({ onLoad, onError, onReplaced, ambient });
  callbacks.current = { onLoad, onError, onReplaced, ambient };
  const retry = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(retry.current), []);

  const post = (type: string, payload: unknown) => frame.current?.contentWindow?.postMessage({ type, payload }, origin);
  const requests = useRef(0);
  const control = (method: string) => post("controller_request", { id: `shop-preview-${method}-${++requests.current}`, namespace: "emote", method, params: [] });
  // A different product may inherit the frame while the previous emote is
  // still playing. Restore sound only once the detail owns a drawn scene.
  const restoreDetailSound = () => {
    const node = frame.current;
    if (card || !node?.hasAttribute("data-preview-card")) return;
    node.removeAttribute("data-preview-card");
    control("enableSound");
  };
  const push = useRef(() => undefined as void);
  push.current = () => {
    const now = live.current;
    if (now.n !== mount.n || now.delivered === serialized) return;
    if (needsMount(mount, now.held, options)) {
      // The iframe retires here, not when React replaces it: nothing it says from now on is the new mount's.
      live.current = liveFor(mount.n + 1, serialized, options);
      setMount(mountWith(mount.n + 1, options));
      return;
    }
    if (!now.ready) return;
    if (answersEveryReload(mount.options) && now.awaiting !== null) {
      // Unity applies no update before its first scene has loaded, so until that scene answers (or the load timeout
      // gives up on it) an update waits for it however long it takes. Bevy would take one, but its answer could not be
      // told from the first scene's.
      if (!now.answered) return;
      const waited = performance.now() - now.sentAt;
      if (waited < UNITY_ANSWER_WAIT_MS) {
        // Sent once the scene before it answers, or once the wait is over.
        window.clearTimeout(retry.current);
        retry.current = window.setTimeout(() => push.current(), UNITY_ANSWER_WAIT_MS - waited);
        return;
      }
      // The scene it is drawing may still answer, for options the page has left: these go to a fresh iframe instead.
      live.current = liveFor(mount.n + 1, serialized, options);
      setMount(mountWith(mount.n + 1, options));
      return;
    }
    now.delivered = serialized;
    now.awaiting = serialized;
    now.sentAt = performance.now();
    const update = updateFor(mount, now.held, options);
    for (const key of setKeys(update as PreviewFrameOptions)) now.held.add(key);
    post("update", { options: update });
  };

  useLayoutEffect(() => {
    const target = slot.current;
    if (!target || !handoff || detailAccount === undefined) return;
    const stash = handoff.current;
    const previous = stash.parked;
    stash.parked = undefined;
    if (previous) window.clearTimeout(previous.timer);
    let node: HTMLIFrameElement;
    let scenes = 1;
    drawn.current = false;
    canPark.current = false;
    // React can reconnect this layout effect with its refs intact after hiding
    // a product. Neither a new boot nor a reused frame has answered this load.
    live.current = liveFor(mount.n, mount.serialized, mount.options);
    const available = previous && performance.now() < previous.deadline && previous.account === detailAccount && previous.node.isConnected;
    const continuing = available && previous.card?.live.delivered === mount.serialized ? previous.card : null;
    if (available && continuing) {
      node = previous.node;
      target.moveBefore(node, null);
      scenes = previous.scenes;
      live.current = { ...continuing.live, n: mount.n };
      drawn.current = continuing.drawn;
      canPark.current = continuing.canPark;
      if (continuing.drawn) {
        queueMicrotask(() => {
          if (frame.current === node && live.current.delivered === latest.current) callbacks.current.onLoad("bevy");
        });
      }
    } else if (available && previous.scenes < MAX_SCENES_PER_FRAME && (!previous.card || previous.card.drawn) && !needsMount(previous.mount, previous.held, mount.options)) {
      node = previous.node;
      target.moveBefore(node, null);
      scenes = previous.scenes + 1;
      // The URL still describes the first item. Clear every option held since then.
      const now = live.current;
      now.ready = true;
      now.engineUp = true;
      const update = updateFor(previous.mount, previous.held, mount.options);
      for (const key of previous.held) now.held.add(key);
      node.contentWindow?.postMessage({ type: "update", payload: { options: update } }, origin);
    } else {
      previous?.node.remove();
      node = document.createElement("iframe");
      node.className = styles.frame ?? "";
      node.title = "3D preview";
      node.allow = "autoplay";
      node.src = mount.src;
      target.append(node);
    }
    frame.current = node;
    if (continuing?.ended && callbacks.current.ambient) control("play");
    return () => {
      frame.current = null;
      const host = stash.host.current;
      // Bound retained engine assets even on a long run through the carousel.
      const transfer = card && live.current.n === mount.n && (drawn.current || live.current.awaiting !== null);
      const finished = drawn.current && live.current.awaiting === null;
      if (document.hidden || !host?.isConnected || !node.isConnected || (!transfer && (!finished || scenes >= MAX_SCENES_PER_FRAME))) {
        node.remove();
        return;
      }
      const suspend = !transfer && stash.catalog && canPark.current;
      const duration = suspend ? CATALOG_MS : HANDOFF_MS;
      if (suspend) {
        node.contentWindow?.postMessage({ type: "park" }, origin);
      } else if (!transfer) {
        node.contentWindow?.postMessage({ type: "controller_request", payload: { id: "shop-handoff", namespace: "emote", method: "pause", params: [] } }, origin);
      }
      discardParked(stash);
      // WebGPU can draw between products. A display:none host would give it a zero-sized viewport.
      const { width, height } = node.getBoundingClientRect();
      host.style.width = `${width}px`;
      host.style.height = `${height}px`;
      if (document.activeElement === node) node.blur();
      host.moveBefore(node, null);
      const pending = transfer ? { live: live.current, drawn: drawn.current, canPark: canPark.current } : undefined;
      const expire = () => {
        const parked = stash.parked;
        if (parked?.node !== node) return;
        // Allow a short same-scene handoff without waking or replaying the
        // outfit. After that, only a finished, pausable engine may stay.
        const remaining = parked.deadline + CATALOG_MS - HANDOFF_MS - performance.now();
        if (stash.catalog && scenes < MAX_SCENES_PER_FRAME && parked.card?.drawn && parked.card.canPark && remaining > 0) {
          parked.card = undefined;
          node.contentWindow?.postMessage({ type: "park" }, origin);
          parked.deadline += CATALOG_MS - HANDOFF_MS;
          parked.timer = window.setTimeout(expire, remaining);
        } else {
          discardParked(stash);
        }
      };
      const timer = window.setTimeout(expire, duration);
      stash.parked = { node, mount, card: pending, deadline: performance.now() + duration, held: live.current.held, account: detailAccount, scenes, timer };
    };
  }, [handoff, mount, origin, detailAccount, card]);

  // Keep the frame muted across the gap between a card and its destination.
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node || !mount.options.bevy) return;
    if (!card) {
      if (drawn.current) restoreDetailSound();
      return;
    }
    node.setAttribute("data-preview-card", "");
    const hide = () => node.contentDocument?.querySelector(".ui")?.setAttribute("hidden", "");
    hide();
    node.addEventListener("load", hide);
    return () => {
      node.removeEventListener("load", hide);
      node.contentDocument?.querySelector(".ui")?.removeAttribute("hidden");
    };
  }, [card, mount, detailAccount]);

  useLayoutEffect(() => {
    // A frame built or reused by hand carries this host's attributes, not the last one's; a change to them leaves it in
    // place. The iframe React renders takes them as props.
    const node = frame.current;
    if (!handoff || !node) return;
    if (decorative) {
      node.tabIndex = -1;
      node.setAttribute("aria-hidden", "true");
      node.setAttribute("data-decorative", "");
    } else {
      node.removeAttribute("tabindex");
      node.removeAttribute("aria-hidden");
      node.removeAttribute("data-decorative");
    }
  }, [handoff, mount, detailAccount, decorative]);

  // Listening starts in the commit that puts the iframe in the document, not one task later: from then on whatever the
  // frame posts is heard, however long the page takes to run its passive effects.
  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // Another preview on the page speaks the same protocol: only this iframe's messages count.
      const now = live.current;
      if (now.n !== mount.n || event.source !== frame.current?.contentWindow || event.origin !== origin) return;
      const { type, payload } = (event.data ?? {}) as { type?: string; payload?: { renderer?: string; message?: string; type?: string; fatal?: boolean; canPark?: boolean } };
      if (type === "emote_event") {
        if (callbacks.current.ambient && payload?.type === "animation_end") control("play");
      } else if (type === "started") {
        // The Bevy page's engine can render: an error from here to the first `load` is about the content. It draws
        // nothing itself, and counts once, before any answer.
        if (mount.options.bevy === true && !now.answered) now.engineUp = true;
      } else if (type === "ready" && now.ready && answersEveryReload(mount.options)) {
        // Unity booting again has lost its scene, and its answer to the first one belongs to the boot before: a fresh
        // iframe with the current options starts over, with a deadline of its own.
        live.current = liveFor(mount.n + 1, latest.current, latestOptions.current);
        setMount(mountWith(mount.n + 1, latestOptions.current));
      } else if (type === "ready") {
        // Every boot, the first or (under Babylon) a reload of the frame, starts again from the URL: what it has lost goes
        // again. What it draws first is the mount URL's scene.
        now.ready = true;
        now.delivered = mount.serialized;
        now.held = setKeys(mount.options);
        now.awaiting = mount.serialized;
        now.sentAt = performance.now();
        push.current();
      } else if (type === "load" || type === "error") {
        drawn.current = type === "load";
        canPark.current = payload?.canPark === true;
        const first = !now.answered;
        now.answered = true;
        // Under Unity or Bevy an answer is for the scene it was drawing; one for options the page has moved on from is not
        // the page's. Babylon answers only for the scene it was last sent (Preview.tsx drops a superseded one).
        const answeredFor = now.awaiting;
        now.awaiting = null;
        // Except a failed first scene: a renderer that could not start applies no update after it, whatever options it was
        // for. A Bevy page that said `started` did start: its first error is about that scene's content, unless the page
        // marks it `fatal` (its renderer died).
        const contentError = type === "error" && first && now.engineUp && payload?.fatal !== true;
        const failedToStart = type === "error" && first && !contentError;
        if (mount.options.bevy === true && type === "error" && !failedToStart && answeredFor !== null && answeredFor !== latest.current) {
          // Bevy's error names no scene, and its renderer dying says so the same way: whatever it was, the options the
          // page has now go to a fresh iframe, with a deadline of its own, rather than to one that may be dead.
          live.current = liveFor(mount.n + 1, latest.current, latestOptions.current);
          setMount(mountWith(mount.n + 1, latestOptions.current));
          return;
        }
        if (!answersEveryReload(mount.options) || answeredFor === null || answeredFor === latest.current || failedToStart) {
          if (type === "load") {
            restoreDetailSound();
            if (callbacks.current.ambient) control("disableSound");
            const renderer = payload?.renderer;
            callbacks.current.onLoad(renderer === "unity" || renderer === "babylon" || renderer === "bevy" ? renderer : undefined);
          } else if (contentError) callbacks.current.onError(payload?.message ?? "", { contentError: true });
          else if (!first)
            callbacks.current.onError(payload?.message ?? "", payload?.fatal === true ? { drawn: true, fatal: true } : { drawn: true });
          else callbacks.current.onError(payload?.message ?? "");
        }
        if (!(answersEveryReload(mount.options) && failedToStart)) push.current();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [origin, mount, card]);

  useEffect(() => {
    if (loadTimeoutMs === undefined) return;
    // The visible time left, and whether the timeout has run: a page hidden just as the time ran out, before the
    // timeout could run, still has it to run (at once) when it is shown again; one that has run never runs again.
    // Visible time is measured on the monotonic clock, so a change to the wall clock neither spends nor extends it.
    let left = loadTimeoutMs;
    let expired = false;
    let since = 0;
    let timer: number | undefined;
    const expire = () => {
      timer = undefined;
      expired = true;
      const now = live.current;
      if (now.n === mount.n && !now.answered) {
        // A timed-out card must not offer its stalled load to the detail.
        if (card) now.awaiting = null;
        callbacks.current.onError("The preview did not load in time.");
      }
    };
    const run = () => {
      since = performance.now();
      timer = window.setTimeout(expire, left);
    };
    const pause = () => {
      window.clearTimeout(timer);
      timer = undefined;
      left = Math.max(0, left - (performance.now() - since));
    };
    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== undefined) pause();
      } else if (timer === undefined && !expired) run();
    };
    if (!document.hidden) run();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearTimeout(timer);
    };
  }, [mount, loadTimeoutMs, card]);

  useEffect(() => {
    if (!decorative) return;
    // A click or a drag on the drawing focuses the frame's document, and keys pressed there never reach this page (an
    // Escape meant for a menu around the frame). Once the pointer is released, focus goes back to the nearest focusable
    // box around the frame, or nowhere. Not before: the preview ends a drag when it loses focus. Only a frame of this
    // site's origin (Bevy) can be watched; a cross-origin one keeps the focus.
    let watched: Window | null = null;
    const handBack = () => {
      const node = frame.current;
      if (!node || document.activeElement !== node) return;
      const box = node.parentElement?.closest<HTMLElement>("[tabindex]");
      if (box) box.focus({ preventScroll: true });
      else node.blur();
    };
    // Every time this page blurs and every time the frame loads a page: `contentWindow` stays the same object across
    // the pages the frame loads, but a listener lives on the page shown when it was added (the blank one, before the
    // preview's page loads), and adding it again is a no-op.
    const watch = () => {
      const inner = frame.current?.contentWindow ?? null;
      if (!inner) return;
      try {
        inner.addEventListener("pointerup", handBack);
      } catch {
        return;
      }
      watched = inner;
    };
    // `load` does not bubble: it reaches the document in the capture phase.
    const onLoad = (event: Event) => {
      if (event.target === frame.current) watch();
    };
    window.addEventListener("blur", watch);
    document.addEventListener("load", onLoad, true);
    return () => {
      window.removeEventListener("blur", watch);
      document.removeEventListener("load", onLoad, true);
      try {
        watched?.removeEventListener("pointerup", handBack);
      } catch {
        // a frame that has navigated away
      }
    };
  }, [decorative]);

  useEffect(() => {
    push.current();
  }, [serialized]);

  useEffect(() => {
    if (mount.n > 0) callbacks.current.onReplaced?.();
  }, [mount.n]);

  const played = useRef(replay);
  useEffect(() => {
    if (replay === played.current) return;
    played.current = replay;
    if (live.current.n === mount.n && live.current.ready) control("play");
  }, [replay]);

  if (handoff) return <div ref={slot} className={styles.slot} />;
  return (
    <iframe
      key={mount.n}
      ref={frame}
      className={styles.frame}
      src={mount.src}
      allow="autoplay"
      title="3D preview"
      data-concealed={concealed || undefined}
      tabIndex={decorative ? -1 : undefined}
      aria-hidden={decorative || undefined}
      data-decorative={decorative || undefined}
    />
  );
}
