import { type ChildProcess } from "node:child_process";

// Each descendant inherits its parent's socket restrictions, including Chromium workers.
export function profile(port?: number) {
  if (process.platform !== "darwin") throw Error("This launcher requires macOS process isolation");
  if (port !== undefined && (!Number.isInteger(port) || port < 1025 || port > 65535)) throw Error("Invalid port");
  return '(version 1)(allow default)(deny network-outbound (remote ip "*:*") (remote unix-socket (regex #"/node[.]ipc$")))' +
    '(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))' +
    '(deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.dnssd.service"))' +
    (port ? '(allow network-outbound (remote tcp "localhost:' + port + '"))' : "");
}

export class Lifetime {
  private stops: (() => unknown)[] = [];
  abort!: (error: Error) => void;
  private failure = new Promise<never>((_, reject) => { this.abort = reject; });
  closing = false;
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
    process.on("SIGINT", interrupt).on("SIGTERM", interrupt);
    try {
      await Promise.race([this.failure, start()]);
    } finally {
      this.closing = true;
      await Promise.allSettled(this.stops.reverse().map(async stop => stop()));
      process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
    }
  }
}
