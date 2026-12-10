// Content validators for the client's static files. The default validator is the file's size and
// modification time; a packaged build carries one fixed time, so two builds of a file with the
// same length would share a validator and a revalidating browser would keep the previous bytes.
// The Explorer's JS glue is such a file: only an eight-character export name changes between builds.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

type Known = { size: number; mtimeMs: number; etag: Promise<string> };
type Next = (error?: unknown) => void;

/**
 * The file under `base` that the static handler answers `pathname` with, if it may be one.
 * `pathname` is the request's path as sent, up to the first `?` or `#`: the static handler reads
 * it without resolving it as a URL, so `//a/b.js` is `a/b.js` here too. Paths it would resolve
 * further get no validator from here.
 */
export function staticFile(base: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
  const segments = decoded.split("/").filter(Boolean);
  // Dot segments and dotfiles: left to the static handler, which sends them with no validator.
  if (segments.some((segment) => segment.startsWith("."))) return undefined;
  if (decoded.endsWith("/")) segments.push("index.html");
  return segments.length ? join(base, ...segments) : undefined;
}

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  // Weak: the same validator names the compressed and the identity representation.
  return `W/"${hash.digest("hex").slice(0, 32)}"`;
}

/**
 * Sets `ETag` from the bytes of the file the static handler mounted on `root` is about to send.
 * Mount it before that handler, which keeps a validator already set and answers conditional
 * requests against it. Each file is read once for as long as its size and time stay the same;
 * `warm` reads every file ahead of its first request. A read that fails is tried again by the
 * next request. Pair it with `etag: false` and `lastModified: false` on the static handler: a file
 * this cannot name then goes out with no validator, not the one of its size and time, and the
 * fixed time is a validator too, so a cache revalidating by date alone would keep a changed file.
 */
export function contentEtag(root: string, read: (file: string) => Promise<string> = digest) {
  const base = resolve(root);
  const known = new Map<string, Known>();
  const etagOf = async (file: string): Promise<string | undefined> => {
    const found = await stat(file);
    if (!found.isFile()) return undefined;
    let entry = known.get(file);
    if (!entry || entry.size !== found.size || entry.mtimeMs !== found.mtimeMs) {
      entry = { size: found.size, mtimeMs: found.mtimeMs, etag: read(file) };
      known.set(file, entry);
      entry.etag.catch(() => known.get(file) === entry && known.delete(file));
    }
    return entry.etag;
  };
  const walk = async (dir: string, skip: string[]): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const file = join(dir, name);
      if (name.startsWith(".") || skip.includes(file)) continue;
      try {
        if ((await stat(file)).isDirectory()) await walk(file, skip);
        else await etagOf(file);
      } catch {
        // Unreadable: a request for it finds out.
      }
    }
  };
  /** Reads every file under the root, one at a time, but for the `skip` directories. */
  const warm = (skip: string[] = []) => walk(base, skip.map((dir) => resolve(dir))).catch(() => undefined);
  const handler = async (req: IncomingMessage, res: ServerResponse, next: Next) => {
    if (req.method === "GET" || req.method === "HEAD") {
      try {
        const file = staticFile(base, (req.url ?? "/").split(/[?#]/)[0]);
        const etag = file && (await etagOf(file));
        if (etag) res.setHeader("ETag", etag);
      } catch {
        // No such file, or unreadable: the static handler or a route answers.
      }
    }
    next();
  };
  return Object.assign(handler, { warm });
}

/** After the static handler: a request it left to the routes must not carry a file's validator. */
export function dropEtag(_req: IncomingMessage, res: ServerResponse, next: Next) {
  res.removeHeader("ETag");
  next();
}
