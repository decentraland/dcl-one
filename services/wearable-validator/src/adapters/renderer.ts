/** The Explorer's `item_render`: one long-running process shared by every item, replaced every few jobs. */
import type { IConfigComponent, ILoggerComponent } from "@well-known-components/interfaces";
import type { Renderer } from "@dcl-regenesislabs/wearable-validator";
import { createNativeRenderer, probeRenderer, type RendererProbe, type RendererUser } from "@dcl-regenesislabs/wearable-validator/native";

export interface IRendererComponent {
  /** The renderer, for one item; its stop() leaves the process to the next item. */
  forItem(itemId: string): Promise<Renderer>;
  /** Draws a stock item: whether this host can render at all. */
  probe(): Promise<RendererProbe>;
  stop(): Promise<void>;
}

export interface RendererSettings {
  command: string;
  realm: string;
  build: string;
  workDirectory?: string;
  jobTimeoutMs?: number;
  jobsPerProcess?: number;
  user?: RendererUser;
}

/** `uid:gid`; only root can start a process as another user, so anyone else runs the renderer as itself. */
export function rendererUser(value: string | undefined, uid = process.getuid?.()): RendererUser | undefined {
  if (uid !== 0) return undefined;
  const match = /^(\d+):(\d+)$/.exec(value ?? "1000:1000");
  if (!match) throw new Error(`ITEM_RENDER_USER must be uid:gid, such as 1000:1000; got "${value}".`);
  const user = { uid: Number(match[1]), gid: Number(match[2]) };
  if (user.uid === 0) throw new Error("ITEM_RENDER_USER must not be root: the renderer parses creators' files.");
  return user;
}

export async function rendererSettings(config: IConfigComponent): Promise<RendererSettings> {
  const realm = (await config.getString("DCL_PEER_BASE"))?.replace(/\/+$/, "");
  if (!realm) throw new Error("DCL_PEER_BASE is required: the node's root, which serves the base avatars the renderer draws items on.");
  return {
    command: (await config.getString("ITEM_RENDER_BIN")) || "item_render",
    realm,
    build: (await config.getString("ITEM_RENDER_BUILD")) || "unversioned",
    workDirectory: (await config.getString("ITEM_RENDER_WORK_DIR")) || undefined,
    jobTimeoutMs: await config.getNumber("ITEM_RENDER_JOB_TIMEOUT_MS"),
    jobsPerProcess: await config.getNumber("ITEM_RENDER_JOBS_PER_PROCESS"),
    user: rendererUser(await config.getString("ITEM_RENDER_USER"))
  };
}

export async function createRendererComponent(components: { config: IConfigComponent; logs: ILoggerComponent }): Promise<IRendererComponent> {
  const { config, logs } = components;
  const log = logs.getLogger("renderer");
  const settings = await rendererSettings(config);
  log.info("renderer", { command: settings.command, realm: settings.realm, build: settings.build, isolated: String(Boolean(settings.user)) });
  if (!settings.user) log.warn("the renderer runs as this process's user and can read its environment; run the job as root to isolate it");
  let item = "";
  const renderer = await createNativeRenderer({ ...settings, onLog: (message, fields) => log.info(message, { item, ...fields }) });
  return {
    forItem: async (itemId) => {
      item = itemId;
      return { buildId: renderer.buildId, capture: renderer.capture, stop: async () => {} };
    },
    probe: () => probeRenderer({ ...settings, onLog: (message, fields) => log.info(message, { probe: "true", ...fields }) }),
    stop: () => renderer.stop()
  };
}
