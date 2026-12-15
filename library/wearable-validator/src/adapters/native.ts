/**
 * The /native entry: the Explorer's headless `item_render`, which draws an item that exists only as local files with
 * the engine's own avatar code. One long-running process takes JSON jobs on stdin and answers one JSON line per job on
 * stdout, writing transparent PNGs to a folder. Node-only.
 * Previous hop: checks/rendering/* ask for CaptureRequests. Next hop: the pictures come back as CaptureRecords.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, chown, mkdir, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { digest, digestJson, RenderError } from "../logic/captures.js";
import { isGlb, isGltfJson, readGlbJsonChunk } from "../logic/gltf.js";
import { decodePngSafe } from "../logic/images.js";
import { manifest } from "../manifest/index.js";
import type { CaptureRecord, CaptureRequest, RenderInput, Renderer } from "../types.js";

export interface RendererUser {
  uid: number;
  gid: number;
}

export interface NativeRendererOptions {
  /** `item_render`, or a wrapper that runs it with the same arguments. */
  command: string;
  /** The catalyst root that serves the base avatars: the node's own (`--realm`). */
  realm: string;
  /** Identity of the renderer build: part of buildId, so another build's pictures are never reused. */
  build: string;
  /** Where item files and pictures are written. */
  workDirectory?: string;
  /** One job's deadline, sent to the renderer; past it and a grace period the process is killed. */
  jobTimeoutMs?: number;
  /** Jobs one renderer process runs before it is replaced: every job registers its folders as file roots. */
  jobsPerProcess?: number;
  /** Run the renderer as this user, which cannot read this process's environment. Needs root. */
  user?: RendererUser;
  onCapture?: (capture: CaptureRecord) => void;
  onLog?: (message: string, fields?: Record<string, unknown>) => void;
}

interface RenderedFile { path: string; bodyShape: string; yaw: number; time?: number; opaquePixels?: number }
interface JobResult { id: string | null; ok: boolean; error?: string; retryable?: boolean; files?: RenderedFile[]; ms?: number; frames?: number }

export const DEFAULT_JOBS_PER_PROCESS = 40;
// item_render answers its own deadline as a retryable failure; the kill is for a process that stopped answering
const KILL_GRACE_MS = 15_000;
const graceFor = (deadlineMs: number): number => Math.min(KILL_GRACE_MS, Math.ceil(deadlineMs / 10));
// a picture is 1 MiB of raw RGBA at most; the rest is room for a PNG that does not compress
export const MAX_PICTURE_BYTES = 4 * 1024 * 1024;

// what the renderer inherits: never the host's tokens
const RENDERER_ENV = [
  "PATH", "TMPDIR", "LANG", "TZ", "SSL_CERT_FILE", "LP_NUM_THREADS", "MESA_SHADER_CACHE_DIR",
  "WGPU_BACKEND", "VK_DRIVER_FILES", "VK_ICD_FILENAMES", "LD_LIBRARY_PATH", "RUST_LOG", "RUST_BACKTRACE"
];

const shapeLabel = (bodyShape: string): "male" | "female" => (/BaseFemale$/i.test(bodyShape) ? "female" : "male");
const same = (a: number, b: number): boolean => Math.abs(a - b) < 1e-4;

export async function createNativeRenderer(options: NativeRendererOptions): Promise<Renderer> {
  const size = manifest.rendering.imageSizePx;
  const workDirectory = resolve(options.workDirectory ?? join(tmpdir(), "wearable-validator-native"));
  const jobTimeoutMs = options.jobTimeoutMs ?? manifest.rendering.loadTimeoutMs;
  const jobsPerProcess = options.jobsPerProcess ?? DEFAULT_JOBS_PER_PROCESS;
  const log = options.onLog ?? (() => {});
  const buildId = await digestJson({ renderer: "item_render", build: options.build, size, platform: process.platform, architecture: process.arch });
  let server: RenderServer | undefined;
  let queued: Promise<unknown> = Promise.resolve();

  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queued.then(work, work);
    queued = result.catch(() => {});
    return result;
  };

  const retire = (): void => {
    server?.kill();
    server = undefined;
  };

  async function capture(input: RenderInput, requests: CaptureRequest[], signal?: AbortSignal): Promise<CaptureRecord[]> {
    signal?.throwIfAborted();
    if (requests.some((request) => request.rendererBuild !== buildId)) throw new Error("Capture requests target a different renderer build.");
    if (requests.some((request) => request.size !== size)) throw new Error(`The renderer draws ${size} px pictures only.`);
    return serialize(async () => {
      const run = randomUUID();
      const folder = join(workDirectory, "items", run);
      try {
        const entity = await writeItem(input, join(folder, "item"), options.user);
        const records: CaptureRecord[] = [];
        for (const [index, group] of groupRequests(requests).entries()) {
          signal?.throwIfAborted();
          if (server && server.jobs >= jobsPerProcess) retire();
          server ??= await startServer(options, workDirectory, log);
          const jobId = `${run}-${index}`;
          const result = await server.run(jobFor(jobId, entity, input, group, jobTimeoutMs), jobTimeoutMs + graceFor(jobTimeoutMs), signal).catch((error: unknown) => {
            // a wedged or crashed renderer cannot be trusted with the next job
            retire();
            throw error;
          });
          const jobFolder = join(server.out, jobId);
          try {
            if (!result.ok) throw new RenderError(`The renderer could not draw the item: ${result.error ?? "unknown error"}`, result.retryable === true);
            for (const request of group) {
              const file = (result.files ?? []).find((f) => f.bodyShape === shapeLabel(request.bodyShape) && same(f.yaw, request.azimuthDegrees)
                && (f.time === undefined || same(f.time, timeOf(input, request))));
              if (!file) throw new RenderError(`The renderer returned no picture for ${request.id}.`, true);
              const picture = resolve(server.out, file.path);
              if (!picture.startsWith(jobFolder + "/")) throw new Error(`The renderer answered with a picture outside its job folder for ${request.id}.`);
              // O_NOFOLLOW guards the file alone: the renderer could have swapped a folder above it for a link
              const actual = await realpath(dirname(picture));
              if (actual !== join(await realpath(server.out), relative(server.out, dirname(picture)))) {
                throw new Error(`The renderer's picture for ${request.id} is behind a link, not in its job folder.`);
              }
              const bytes = await readPicture(picture, request.id);
              const png = decodePngSafe(bytes);
              if (!png || png.width !== size || png.height !== size) throw new Error(`The renderer's picture for ${request.id} is not a ${size} px PNG.`);
              const record: CaptureRecord = { request, bytes, sha256: await digest(bytes), width: png.width, height: png.height };
              options.onCapture?.(record);
              records.push(record);
            }
          } finally {
            await rm(jobFolder, { recursive: true, force: true });
          }
        }
        return records;
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    });
  }

  async function stop(): Promise<void> {
    retire();
  }

  return { buildId, capture, stop };
}

// the renderer's account writes this folder: a link, a FIFO or an endless file must not reach the job
async function readPicture(path: string, id: string): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") throw new Error(`The renderer's picture for ${id} is a link, not a file.`);
    throw error;
  });
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error(`The renderer's picture for ${id} is not a regular file.`);
    if (stats.size > MAX_PICTURE_BYTES) throw new Error(`The renderer's picture for ${id} is larger than ${MAX_PICTURE_BYTES} bytes.`);
    const bytes = new Uint8Array(stats.size);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

export interface RendererProbe {
  ok: boolean;
  ms: number;
  error?: string;
  retryable?: boolean;
}

// a stock item every catalyst serves: drawing it proves the renderer, the graphics driver and the realm together
const PROBE_URN = "urn:decentraland:off-chain:base-avatars:blue_bandana";

/** Starts the renderer and draws one picture of a stock item: what a host can actually do, answered at startup. */
export async function probeRenderer(options: Omit<NativeRendererOptions, "build" | "onCapture" | "jobsPerProcess"> & { timeoutMs?: number }): Promise<RendererProbe> {
  const started = Date.now();
  const workDirectory = resolve(options.workDirectory ?? join(tmpdir(), "wearable-validator-native"));
  const timeoutMs = options.timeoutMs ?? manifest.rendering.loadTimeoutMs;
  let server: RenderServer | undefined;
  try {
    server = await startServer(options, workDirectory, options.onLog ?? (() => {}));
    const job = { id: `probe-${randomUUID()}`, urn: PROBE_URN, bodyShapes: ["male"], yaws: [0], size: manifest.rendering.imageSizePx, deadlineMs: timeoutMs };
    const result = await server.run(job, timeoutMs + graceFor(timeoutMs));
    const drawn = result.ok && result.files?.length === 1 && (result.files[0].opaquePixels ?? 1) > 0;
    return drawn ? { ok: true, ms: Date.now() - started } : { ok: false, ms: Date.now() - started, error: result.error ?? "no picture came back", retryable: result.retryable === true };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error), retryable: true };
  } finally {
    server?.kill();
  }
}

const timeOf = (input: RenderInput, request: CaptureRequest): number =>
  request.timeFraction ?? (input.itemType === "emote" ? 0 : manifest.rendering.wearablePoseFraction);

/** One job per body shape, view, pose and skin: the renderer draws every yaw and time of a job from one load. */
function groupRequests(requests: CaptureRequest[]): CaptureRequest[][] {
  const groups = new Map<string, CaptureRequest[]>();
  for (const request of requests) {
    const key = [request.bodyShape, request.view, request.pose ?? "", request.skin ?? ""].join("|");
    groups.set(key, [...(groups.get(key) ?? []), request]);
  }
  return [...groups.values()];
}

function jobFor(id: string, entity: object, input: RenderInput, group: CaptureRequest[], deadlineMs: number): Record<string, unknown> {
  const [first] = group;
  const { skin, wearablePose } = manifest.rendering;
  const yaws = [...new Set(group.map((request) => request.azimuthDegrees))];
  const times = [...new Set(group.map((request) => timeOf(input, request)))];
  const job = { id, entity, bodyShapes: [shapeLabel(first.bodyShape)], yaws, skin: first.skin ?? skin, size: first.size, deadlineMs };
  if (input.itemType === "emote") return { ...job, view: "avatar", times };
  if (first.view === "wearable") return { ...job, view: "wearable" };
  return { ...job, view: "avatar", pose: first.pose ?? wearablePose, times };
}

/** The item's files on disk, readable by the renderer's user, and the entity definition pointing at them. */
async function writeItem(input: RenderInput, directory: string, user: RendererUser | undefined): Promise<object> {
  const urls = new Map<string, string>();
  // only what the representations draw, and only inside the item's folder: a file name is the creator's (or a publisher's)
  const drawn = new Set((input.item.representations ?? []).flatMap((rep) => rep.contents));
  for (const key of drawn) {
    const bytes = input.files.get(key);
    if (!bytes) continue;
    assertInsideItem(key, bytes);
    const path = resolve(directory, key);
    const inside = relative(resolve(directory), path);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`"${key}" is not a file inside the item. Rename it and export the item again.`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    urls.set(key, pathToFileURL(path).href);
  }
  await mkdir(directory, { recursive: true });
  await shareReadOnly(dirname(directory), user);
  const representations = (input.item.representations ?? []).map((rep) => ({
    bodyShapes: rep.bodyShapes,
    mainFile: rep.mainFile,
    contents: rep.contents.map((key) => {
      const url = urls.get(key);
      if (!url) throw new Error(`Add the declared preview file "${key}".`);
      return { key, url };
    }),
    overrideHides: rep.overrideHides ?? [],
    overrideReplaces: rep.overrideReplaces ?? []
  }));
  const id = "urn:decentraland:off-chain:preview:visual-review";
  return input.itemType === "emote"
    ? { id, emoteDataADR74: { category: input.category, loop: input.item.loop ?? false, representations } }
    : { id, data: { category: input.category, hides: input.item.hides ?? [], replaces: input.item.replaces ?? [], representations } };
}

// the engine fetches whatever URI a model names, from inside the renderer's network: only embedded data, or a
// relative path that stays in the item's folder (smart wearables keep textures next to their models), is drawn
function assertInsideItem(key: string, bytes: Uint8Array): void {
  const json = modelJson(bytes);
  if (!json) return;
  for (const list of [json.buffers, json.images]) {
    for (const entry of Array.isArray(list) ? list : []) {
      const uri = entry && typeof entry === "object" && "uri" in entry ? entry.uri : undefined;
      if (typeof uri === "string" && pointsOutside(key, uri)) throw new Error(`"${key}" points at a file outside the item (${uri.slice(0, 80)}). Embed it in the model, or ship it in the item and name it by a relative path.`);
    }
  }
}

/** The glTF JSON of a GLB or of any file that parses as JSON (a .gltf, whatever it is named); undefined otherwise. */
function modelJson(bytes: Uint8Array): Record<string, unknown> | undefined {
  if (isGlb(bytes)) return readGlbJsonChunk(bytes);
  if (!isGltfJson(bytes)) return undefined;
  try {
    const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined;
  } catch {
    // not JSON: the engine cannot read it as glTF either
    return undefined;
  }
}

// a URI is unescaped once more by the URL parser, which then treats %2e%2e as "..": after one decode, nothing that
// could still be an escape, scheme, query or Windows path is allowed, and the path must land inside the item
function pointsOutside(key: string, uri: string): boolean {
  if (uri.startsWith("data:")) return false;
  let path: string;
  try {
    path = decodeURIComponent(uri);
  } catch {
    return true;
  }
  if (/[%?#:\\]/.test(path) || path.startsWith("/")) return true;
  const target = posix.normalize(posix.join(posix.dirname(key), path));
  return target === ".." || target.startsWith("../");
}

// readable by the renderer's group, writable by nobody but this process
async function shareReadOnly(path: string, user: RendererUser | undefined): Promise<void> {
  if (user) await chown(path, process.getuid?.() ?? 0, user.gid);
  await chmod(path, 0o750);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await shareReadOnly(child, user);
    else {
      if (user) await chown(child, process.getuid?.() ?? 0, user.gid);
      await chmod(child, 0o640);
    }
  }
}

interface RenderServer {
  /** The folder the renderer writes pictures to: `<out>/<job id>`. */
  out: string;
  /** Jobs sent to this process. */
  jobs: number;
  run(job: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<JobResult>;
  kill(): void;
}

/**
 * A renderer process with a folder of its own for pictures and its home: as `user`, the only folders it may write.
 * Every folder above the work directory's items stays the caller's.
 */
async function startServer(options: Pick<NativeRendererOptions, "command" | "realm" | "user">, workDirectory: string, log: (message: string, fields?: Record<string, unknown>) => void): Promise<RenderServer> {
  const { command, realm, user } = options;
  const root = join(workDirectory, "renderers", randomUUID());
  const out = join(root, "out");
  const home = join(root, "home");
  await mkdir(workDirectory, { recursive: true });
  await mkdir(out, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(join(workDirectory, "items"), { recursive: true });
  if (user) {
    for (const path of [workDirectory, join(workDirectory, "renderers"), join(workDirectory, "items"), root]) {
      await chown(path, process.getuid?.() ?? 0, user.gid);
      await chmod(path, 0o750);
    }
    for (const path of [out, home]) await chown(path, user.uid, user.gid);
  }
  const env: Record<string, string> = { HOME: home, DCL_PROFILE_DIR: home, DCL_PEER_BASE: realm };
  for (const key of RENDERER_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // its own process group, so a kill of the group takes the scene sidecar too; once the renderer has exited, the
  // sidecar's own parent-death signal (Linux) has already ended it
  const child: ChildProcessWithoutNullStreams = spawn(command, ["--serve", "--out", out, "--realm", realm], {
    env, cwd: home, stdio: ["pipe", "pipe", "pipe"], detached: true, ...(user ? { uid: user.uid, gid: user.gid } : {})
  });
  const waiting = new Map<string, { resolve: (result: JobResult) => void; reject: (error: Error) => void }>();
  const tail: string[] = [];
  let exited: Error | undefined;
  let jobs = 0;
  const fail = (error: Error): void => {
    exited ??= error;
    for (const job of waiting.values()) job.reject(exited);
    waiting.clear();
  };
  log("renderer started", { command, pid: child.pid, isolated: Boolean(user) });
  // the engine logs to stdout too: only lines that start with `{` are results
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("{")) return;
    let result: JobResult;
    try {
      result = JSON.parse(line) as JobResult;
    } catch {
      return;
    }
    if (typeof result.id === "string") waiting.get(result.id)?.resolve(result);
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    tail.push(line);
    if (tail.length > 30) tail.shift();
  });
  child.stdin.on("error", () => {});
  child.on("error", (error) => fail(new Error(`The renderer could not start (${command}): ${error.message}`)));
  child.on("exit", (code, signal) => fail(new RenderError(`The renderer exited (${signal ?? code}). Its last log lines: ${tail.slice(-5).join(" | ")}`, true)));
  return {
    out,
    get jobs() {
      return jobs;
    },
    run(job, timeoutMs, signal) {
      if (exited) return Promise.reject(exited);
      jobs++;
      return new Promise<JobResult>((resolve, reject) => {
        const id = String(job.id);
        const settle = (finish: () => void): void => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          waiting.delete(id);
          finish();
        };
        const timer = setTimeout(() => settle(() => reject(new RenderError(`The renderer did not answer within ${Math.round(timeoutMs / 1000)} s.`, true))), timeoutMs);
        const abort = (): void => settle(() => reject(signal?.reason ?? new Error("The capture was aborted.")));
        signal?.addEventListener("abort", abort, { once: true });
        waiting.set(id, { resolve: (result) => settle(() => resolve(result)), reject: (error) => settle(() => reject(error)) });
        child.stdin.write(JSON.stringify(job) + "\n");
      });
    },
    kill() {
      child.stdin.end();
      // a reaped leader's pid, and so the group id, may belong to another process: the sidecar's own parent-death
      // signal covers that case on Linux
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      rm(root, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => log("could not remove the renderer's folder", { folder: root, reason: error instanceof Error ? error.message : String(error) }));
    }
  };
}
