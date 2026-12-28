// The built Sites server: `node scripts/serve/main.mts <server-build-path>`. It serves what
// @react-router/serve's own CLI serves, the same way (/assets immutable, every other client file
// revalidated, then the routes; PORT and HOST name the listener), with three differences. Sites trusts
// the gateway's scheme, the revalidated files answer with a validator of their bytes and no date
// (content-etag.mts), and a missing /assets file answers a 404 that no cache keeps. It follows that CLI
// as of the version upstream.test.mts names; compare the two again when the version changes.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { contentEtag, dropEtag } from "./content-etag.mts";

process.env.NODE_ENV = process.env.NODE_ENV ?? "production";

// The server's own modules, from the package that pins them (no second copy in this package).
const serve = createRequire(createRequire(import.meta.url).resolve("@react-router/serve/package.json"));
const express = serve("express");
const compression = serve("compression");
const morgan = serve("morgan");
const { createRequestHandler } = serve("@react-router/express");

serve("source-map-support").install({
  retrieveSourceMap(source: string) {
    if (!source.startsWith("file://")) return null;
    const map = `${fileURLToPath(source)}.map`;
    return fs.existsSync(map) ? { url: source, map: fs.readFileSync(map, "utf8") } : null;
  },
});

const buildArg = process.argv[2];
if (!buildArg) {
  console.error("Usage: node scripts/serve/main.mts <server-build-path>, e.g. build/server/index.js");
  process.exit(1);
}
const build = await import(pathToFileURL(path.resolve(buildArg)).href);

function mountPath(publicPath: string): string {
  let pathname = publicPath;
  try {
    pathname = new URL(publicPath).pathname;
  } catch {
    // already a path
  }
  return pathname.startsWith("/") ? pathname : `/${pathname}`;
}

const client: string = build.assetsBuildDirectory;
const mount = mountPath(build.publicPath);
const app = express();
app.disable("x-powered-by");
// Sites accepts traffic from the local or private gateway, which replaces forwarded headers.
app.set("trust proxy", "loopback, uniquelocal");
app.use(compression());
const assets = path.posix.join(mount, "assets");
app.use(assets, express.static(path.join(client, "assets"), { immutable: true, maxAge: "1y" }));
// The revalidated files: validated by their bytes alone, so without the packaged build's one date
// and without the static handler's own validator of size and time.
const revalidated = { etag: false, lastModified: false };
const validators = contentEtag(client);
app.use(mount, validators, express.static(client, revalidated), dropEtag);
app.use(express.static("public", { maxAge: "1h" }));
const wellKnown = path.join(client, ".well-known");
app.use("/.well-known", contentEtag(wellKnown), express.static(wellKnown, revalidated), dropEtag);
app.use(morgan("tiny"));
// Not in this build, but another pod may have it while a release replaces them.
app.use(assets, (_req: unknown, res: { set(name: string, value: string): { sendStatus(status: number): void } }) => res.set("Cache-Control", "no-store").sendStatus(404));
// Keep Host authoritative even when the adapter reads a forwarded port.
app.use((req: import("node:http").IncomingMessage, _res: unknown, next: () => void) => {
  delete req.headers["x-forwarded-host"];
  next();
});
app.all("/{*splat}", createRequestHandler({ build, mode: process.env.NODE_ENV }));

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST;
const onListen = (error?: Error) => {
  if (error) throw error;
  const address = server.address();
  console.log(`[sites] http://${host || "localhost"}:${address.port}`);
  // Ahead of the first visitor: the Explorer's WASM is the long read. /assets needs no validator.
  void validators.warm([path.join(client, "assets")]);
};
const server = host ? app.listen(port, host, onListen) : app.listen(port, onListen);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => server.close(console.error));
}
