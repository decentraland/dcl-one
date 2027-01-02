import { type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wallUp } from "./linux-wall.mts";

// Each descendant inherits its parent's socket restrictions, including Chromium workers.
export function profile(port?: number, extra: number[] = []) {
  if (process.platform !== "darwin") throw Error("This launcher requires macOS process isolation");
  const ports = port === undefined ? [] : [port, ...extra];
  if (ports.some(p => !Number.isInteger(p) || p < 1025 || p > 65535)) throw Error("Invalid port");
  return '(version 1)(allow default)(deny network-outbound (remote ip "*:*") (remote unix-socket (regex #"/node[.]ipc$")))' +
    '(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))' +
    '(deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.dnssd.service"))' +
    ports.map(p => '(allow network-outbound (remote tcp "localhost:' + p + '"))').join("");
}

/** On Linux, one wall around the whole run takes the place of a sandbox for each child. */
export const walled = () => process.platform === "linux" && wallUp;

/** The program and arguments that start a child which reaches only these local ports. */
export function contained(ports: number[], program: string, ...args: string[]): [string, string[]] {
  return walled() ? [program, args]
    : ["/usr/bin/sandbox-exec", ["-p", profile(ports[0], ports.slice(1)), program, ...args]];
}

export class Lifetime {
  private stops: (() => unknown)[] = [];
  abort!: (error: Error) => void;
  private failure = new Promise<never>((_, reject) => { this.abort = reject; });
  closing = false;
  private directory?: { path: string; fd: number };

  createRoot() {
    if (this.directory || this.closing) throw Error("Run directory already allocated");
    const path = mkdtempSync(join(realpathSync(tmpdir()), "shop-"));
    this.directory = { path, fd: openSync(path, "r") };
    return path;
  }

  private finish(passed: boolean) {
    if (!this.directory) return;
    const { path, fd } = this.directory;
    let removed = false;
    try {
      if (!passed) return;
      const { dev, ino } = fstatSync(fd, { bigint: true });
      const current = lstatSync(path, { bigint: true });
      const { dev: device } = current;
      if (!current.isDirectory() || device !== dev || current.ino !== ino || realpathSync(path) !== path)
        throw Error("Run directory replaced");
      rmSync(path, { recursive: true });
      removed = true;
    } finally {
      closeSync(fd);
      if (!removed) console.error("Run directory kept at", path);
    }
  }

  own(stop: () => unknown) {
    if (this.closing) { void stop(); throw Error("Stack stopped"); }
    this.stops.push(stop);
  }
  watch(child: ChildProcess, name: string) {
    const failed = () => this.abort(Error(name + " stopped"));
    child.once("error", failed);
    const closed = new Promise<void>(resolve => child.once("close", () => { resolve(); failed(); }));
    this.own(async () => {
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), 5000);
      await closed;
      clearTimeout(force);
    });
  }
  async run(start: () => Promise<void>) {
    const interrupt = () => this.abort(Error("Interrupted"));
    process.on("SIGINT", interrupt).on("SIGTERM", interrupt).on("SIGHUP", interrupt);
    let passed = false;
    try {
      await Promise.race([this.failure, start()]);
      passed = true;
    } finally {
      this.closing = true;
      const stopped = await Promise.allSettled(this.stops.reverse().map(async stop => stop()));
      process.off("SIGINT", interrupt).off("SIGTERM", interrupt).off("SIGHUP", interrupt);
      const failed = stopped.some(result => result.status === "rejected");
      this.finish(passed && !failed);
      if (passed && failed) throw Error("Stack shutdown failed");
    }
  }
}

const sources = ["browser balance", "gateway balance", "gateway picture"] as const;
const checks = ["before login", "frame", "origin", "redirect", "method", "path", "query", "size", "body",
  "id", "RPC method", "token", "selector", "account", "parameters", "reply", "host", "peer"] as const;
export type ReadCheck = typeof checks[number];
export class ReadFailure extends Error {
  constructor(source: typeof sources[number], check: ReadCheck) {
    super("Unexpected local read (" + source + ", " + check + ")");
  }
}
const readFailures = new Set(sources.flatMap(source => checks.map(check => new ReadFailure(source, check).message)));

/** Where a check failed: our own files and lines only, never a message or a value. */
export function failedAt(error: unknown) {
  const calls = error instanceof Error ? error.stack?.split("\n").filter(line => /^ {4}at /.test(line)) ?? [] : [];
  return calls.flatMap(line => /\/([\w.-]+\.mts:\d+:\d+)\)?$/.exec(line)?.[1] ?? []).slice(0, 6);
}

export function localFailure(error: unknown) {
  // Never print page text, wallet details or a raw exception.
  if (error instanceof ReadFailure && readFailures.has(error.message)) return error.message;
  return error instanceof Error && [
    "Local Shop response too large", "Local Shop request timed out",
    "sepolia pinned state unavailable", "amoy pinned state unavailable", "Wallet refused a request", "Unsafe cache directory",
    "This launcher requires macOS process isolation", "Browser stopped", "Outside browser request", "Fork unavailable",
    "amoy stopped", "sepolia stopped", "startup timed out after 90 seconds", "Stack shutdown failed", "Run directory replaced",
    "Unexpected local request", "Local trade request refused",
    "Write to the local Ethereum fork", "Write to the local Amoy fork", "Write during a search", "Wallet request during a search", "Write while reading the bells", "Wallet request while reading the bells",
    "Incomplete login", "Interrupted", "Shop stopped", "Sites stopped", "database stopped",
  ].includes(error.message) ? error.message : error instanceof Error && error.name === "TimeoutError"
    ? "timed out waiting for the page" : "check failed";
}
