import { useEffect, useRef, useState } from "react";

export type IntercomSettings = {
  readonly alignment?: "left" | "right";
  readonly vertical_padding?: number;
};

type IntercomFn = (...args: unknown[]) => void;
type IntercomWindow = Window & {
  Intercom?: IntercomFn;
  intercomSettings?: IntercomSettings;
};

export const INTERCOM_WIDGET_URL = "https://widget.intercom.io/widget/";

function intercomWindow(): IntercomWindow | null {
  return typeof window === "undefined" ? null : (window as IntercomWindow);
}

function client(): IntercomFn | null {
  const fn = intercomWindow()?.Intercom;
  return typeof fn === "function" ? fn : null;
}

type IntercomStub = IntercomFn & { q: unknown[][]; c: (args: unknown[]) => void };

function installStub(win: IntercomWindow): IntercomStub {
  const stub = ((...args: unknown[]) => stub.c(args)) as IntercomStub;
  stub.q = [];
  stub.c = (args) => {
    stub.q.push(args);
  };
  win.Intercom = stub;
  return stub;
}

export function loadIntercom(appId: string, settings: IntercomSettings, doc: Document = document): Promise<void> {
  const win = intercomWindow();
  if (!win) return Promise.reject(new Error("Intercom loads only in the browser"));
  win.intercomSettings = settings;
  let script = Array.from(doc.querySelectorAll<HTMLScriptElement>("script[data-intercom]")).find(
    (candidate) => candidate.dataset.intercom === appId,
  );
  if (script?.dataset.loaded === "true") return Promise.resolve();
  if (!script) {
    if (!client()) installStub(win);
    script = doc.createElement("script");
    script.async = true;
    script.src = `${INTERCOM_WIDGET_URL}${encodeURIComponent(appId)}`;
    script.dataset.intercom = appId;
    doc.body.appendChild(script);
  }
  const loading = script;
  return new Promise((resolve, reject) => {
    const done = () => {
      loading.removeEventListener("error", failed);
      loading.dataset.loaded = "true";
      resolve();
    };
    const failed = () => {
      loading.removeEventListener("load", done);
      loading.remove();
      if ((win.Intercom as Partial<IntercomStub> | undefined)?.q) delete win.Intercom;
      reject(new Error("Failed to load the Intercom script"));
    };
    loading.addEventListener("load", done, { once: true });
    loading.addEventListener("error", failed, { once: true });
  });
}

export function showIntercom(): boolean {
  const fn = client();
  if (!fn) return false;
  fn("show");
  return true;
}

type LiveSession = {
  readonly key: string;
  users: number;
  ready: boolean;
  readonly onReady: Set<() => void>;
  shutdownTimer?: ReturnType<typeof setTimeout>;
};

/**
 * How long a session no page holds waits for the next page to claim it, since a suspending next page mounts late.
 */
export const INTERCOM_HANDOFF_MS = 1000;

// One messenger session per page load: a leaving page hands it to the next page asking for the same workspace and visitor.
let live: LiveSession | null = null;

/** Whether a messenger session is running, being handed between pages, or its widget script is still downloading. */
export function intercomRunning(): boolean {
  if (live !== null) return true;
  return intercomWindow()?.document.querySelector('script[data-intercom]:not([data-loaded="true"])') != null;
}

/** Enable chat only after the workspace accepts this visitor's session. */
export function useIntercom(appId: string, settings: IntercomSettings, wallet?: string | null) {
  const { alignment, vertical_padding } = settings;
  const key = appId ? `${appId}\n${wallet ?? ""}` : "";
  const placement = useRef<IntercomSettings>({});
  const [readyKey, setReadyKey] = useState<string | null>(null);

  // Declared first, so a page taking over a session moves its launcher first. Intercom merges updates, so an unset padding would send its 20px default.
  useEffect(() => {
    placement.current = { alignment, vertical_padding: vertical_padding ?? 20 };
    if (live && live.key === key) client()?.("update", placement.current);
  }, [key, alignment, vertical_padding]);

  useEffect(() => {
    if (!key) return;
    let active = true;
    let session: LiveSession | null = null;
    const markReady = () => {
      if (active) setReadyKey(key);
    };
    const claim = (target: LiveSession) => {
      session = target;
      target.users++;
      if (target.ready) markReady();
      else target.onReady.add(markReady);
    };

    clearTimeout(live?.shutdownTimer);
    if (live) live.shutdownTimer = undefined;
    if (live && live.key === key) {
      claim(live);
    } else {
      if (live) {
        client()?.("shutdown");
        live = null;
      }
      loadIntercom(appId, placement.current)
        .then(() => {
          const fn = client();
          if (!active || !fn) return;
          if (live && live.key === key) return claim(live);
          const booted: LiveSession = { key, users: 0, ready: false, onReady: new Set() };
          live = booted;
          claim(booted);
          fn("ready", () => {
            booted.ready = true;
            booted.onReady.forEach((notify) => notify());
          });
          fn("boot", { app_id: appId, ...placement.current, ...(wallet ? { Wallet: wallet } : {}) });
        })
        .catch((error: unknown) => {
          console.error("Could not render Intercom", error instanceof Error ? error.message : error);
        });
    }
    return () => {
      active = false;
      const leaving: LiveSession | null = session;
      if (!leaving) return;
      leaving.onReady.delete(markReady);
      if (--leaving.users > 0) return;
      leaving.shutdownTimer = setTimeout(() => {
        if (live !== leaving) return;
        client()?.("shutdown");
        live = null;
      }, INTERCOM_HANDOFF_MS);
    };
  }, [key]);

  const chatAvailable = key !== "" && readyKey === key;
  const openMessenger = () => {
    if (!chatAvailable) return false;
    if (showIntercom()) return true;
    setReadyKey(null);
    return false;
  };
  return { chatAvailable, openMessenger };
}
