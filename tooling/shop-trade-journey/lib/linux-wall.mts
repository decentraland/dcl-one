import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";

const reach = (host: string, port: number) => new Promise<string>(resolve => {
  const socket = connect({ host, port, timeout: 5000 });
  const end = (answer: string) => { socket.destroy(); resolve(answer); };
  socket.on("connect", () => end("connected")).on("timeout", () => end("timeout"))
    .on("error", error => end((error as NodeJS.ErrnoException).code ?? "error"));
});

/** Refuses if a socket of the machine's list, in the format of /proc/net/unix, can be reached from here. */
export function checkSockets(list: string) {
  const paths = list.trimEnd().split("\n").slice(1).map(line => /^\S+:(?: +\S+){6} ?(.*)$/.exec(line)?.[1] ?? "unreadable")
    .filter(path => path && !path.startsWith("@")); // Without a name, or abstract: those stay in the machine's own network.
  if (!paths.length) throw Error("The Linux wall is broken: the machine's list of sockets is empty");
  for (const path of paths) {
    if (!path.startsWith("/")) throw Error("The Linux wall can't check a socket with a relative path");
    try { lstatSync(path); } catch (error) {
      // Without access to its folder, it can't be used from here either.
      if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code!)) continue;
    }
    throw Error("The Linux wall is broken: a socket is visible in /" + path.split("/")[1]);
  }
}

/** True once checkWall() has passed in this process. Nothing starts without a sandbox before that. */
export let wallUp = false;

/** Before any key or fork: refuses to go on unless linux-wall.sh is around this process, and works. */
export async function checkWall() {
  // Everything inside the wall can read this user's files, so it is only for a machine without any.
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
    throw Error("On Linux, this runs only on GitHub's temporary machines");
  const devices = readFileSync("/proc/net/dev", "utf8").split("\n").slice(2).filter(Boolean).map(line => line.split(":")[0].trim());
  if (devices.join() !== "lo") throw Error("The Linux wall is missing: there is a network besides loopback");
  const server = createServer(socket => socket.destroy()).listen(0, "127.0.0.1");
  await once(server, "listening");
  const local = await reach("127.0.0.1", (server.address() as AddressInfo).port);
  server.close();
  if (local !== "connected") throw Error("The Linux wall is broken: loopback doesn't work");
  // Addresses reserved for documentation. A timeout would not prove that there is no route.
  for (const host of ["192.0.2.1", "2001:db8::1"])
    if (await reach(host, 443) !== "ENETUNREACH") throw Error("The Linux wall is broken: an outside address has a route");
  if (await lookup("example.com").then(() => true, () => false)) throw Error("The Linux wall is broken: a name lookup worked");
  const sudo = spawnSync("/usr/bin/sudo", ["-n", "/usr/bin/true"], { stdio: "ignore", timeout: 15_000 });
  // Only an answer counts: a sudo that hangs or is killed proves nothing.
  const refused = sudo.status !== null ? sudo.status !== 0 : (sudo.error as NodeJS.ErrnoException)?.code === "ENOENT";
  const status = readFileSync("/proc/self/status", "utf8");
  if (!process.getuid!() || !refused || !/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status))
    throw Error("The Linux wall is broken: there is a way to root");
  checkSockets(readFileSync("/run/outside-sockets", "utf8"));
  if (readdirSync("/tmp").length) throw Error("The run folder isn't empty");
  wallUp = true;
}
