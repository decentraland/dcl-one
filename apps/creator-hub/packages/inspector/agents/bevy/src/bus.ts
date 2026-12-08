/**
 * Same-origin BroadcastChannel bus between this super-user agent scene and the inspector host page: `to:'page'` is agent to inspector (pick and gizmo results), `to:'scene'` is inspector to agent (selection).
 * The message shapes come from the shared `@dcl/inspector-bevy-protocol` package, so both sides cannot drift.
 */
import {
  EDITOR_BUS_CHANNEL,
  type AgentToPage,
  type PageToScene,
  type BusEnvelope,
} from '@dcl/inspector-bevy-protocol';

export type { AgentToPage, PageToScene };

declare const BroadcastChannel: {
  new (name: string): {
    postMessage(msg: unknown): void;
    onmessage: ((ev: { data: unknown }) => void) | null;
  };
};

class Bus {
  #channel = new BroadcastChannel(EDITOR_BUS_CHANNEL);
  #sceneHandlers = new Set<(msg: PageToScene) => void>();

  constructor() {
    this.#channel.onmessage = (ev: { data: unknown }) => {
      const env = ev.data as BusEnvelope;
      if (!env || env.to !== 'scene' || !env.msg) return;
      for (const h of this.#sceneHandlers) h(env.msg as PageToScene);
    };
  }

  postToPage(msg: AgentToPage): void {
    this.#channel.postMessage({ to: 'page', msg });
  }

  onSceneMessage(handler: (msg: PageToScene) => void): () => void {
    this.#sceneHandlers.add(handler);
    return () => this.#sceneHandlers.delete(handler);
  }
}

export const bus = new Bus();
