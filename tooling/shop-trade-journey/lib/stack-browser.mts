import { createHash, X509Certificate } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { LocalSession } from "../local.mts";
import { denyBalance, laneCertificate } from "./stack-gateway.mts";
import { mayRead } from "./stack-forks.mts";
import { chromium, type Page, type Request } from "playwright-core";
import { hexToString, type Hex } from "viem";
import { initiate, complete } from "./email-login.mts";
import { relayPath } from "./stack-send.mts";
import { tradeJourney, type TradeEvidence, type TradeRun } from "./stack-trade-journey.mts";
import { bellJourney, type StoredNotice } from "./stack-bells.mts";
import { purchaseJourney } from "./stack-purchase.mts";
import { cards, LISTED, LOOKING } from "./cases-browse.mts";
import { BUY_NEW } from "./cases-new.mts";
import { tradeRead } from "./stack-trade.mts";
import type { Context } from "./scenarios.mts";
import { catalogue } from "./shop.mts";
import type { StepTools } from "./evidence.mts";
import { DEFAULT_RPC, PAGE_PROVIDER } from "./wallet.mts";
import { profile, walled, ReadFailure, type ReadCheck, type Lifetime } from "./stack-life.mts";
import type { Store } from "./stack-gateway.mts";

export function loginOnly(account: Pick<Store["lane"]["actors"]["a"], "address" | "signMessage">) {
  let connected = false, signed = false;
  const wallet = { signsIn: false };
  async function ask(login: boolean, method: string, params: unknown[]) {
    const accounts = [account.address];
    if (method === "eth_chainId") return "0x13882";
    if (method === "net_version") return "80002";
    if (method === "eth_accounts") return connected ? accounts : [];
    if (method === "eth_requestAccounts" && login && wallet.signsIn) connected = true;
    if (method === "eth_requestAccounts" && connected) return accounts;
    if (method === "personal_sign" && login && connected && wallet.signsIn && !signed && params.length === 2 &&
        String(params[1]).toLowerCase() === account.address.toLowerCase()) {
      const raw = params[0] as Hex;
      const message = hexToString(raw);
      const end = Date.parse(message.split("Expiration: ")[1]);
      if (/^Decentraland Login\nEphemeral address: 0x[a-f0-9]{40}\nExpiration: /.test(message) &&
          message.slice(message.indexOf("Expiration: ")) === "Expiration: " + new Date(end).toISOString() &&
          Math.abs(end - Date.now() - 30 * 86400000) <= 60000) {
        signed = true;
        return account.signMessage({ message: { raw } });
      }
    }
    throw Error("Unexpected wallet request");
  }
  return { ask, wallet, signed: () => signed };
}

export function walletBalance(req: Request, page: Page, sites: string, account: Hex, signed: boolean) {
  const fail = (check: ReadCheck) => new ReadFailure("browser balance", check);
  if (!signed) throw fail("before login");
  let check: ReadCheck = "frame";
  try {
    if (req.frame() !== page.mainFrame()) throw fail(check);
    check = "origin";
    if (new URL(page.url()).origin !== sites) throw fail(check);
    if (req.redirectedFrom()) throw fail("redirect");
    if (req.method() !== "POST") throw fail("method");
    if (req.url() !== sites + "/rpc/polygon") throw fail("path");
    check = "body";
    const data = req.postData();
    if (!data || Buffer.byteLength(data) > 2048) throw fail("size");
    return denyBalance(JSON.parse(data), account, "browser balance");
  } catch (error) {
    throw error instanceof ReadFailure ? error : fail(check);
  }
}

/** Whether a page's request to a local fork only reads. The fork refuses every other method, and here it also stops the run. */
export function onlyReads(req: Pick<Request, "method" | "postData">) {
  try {
    const calls = [JSON.parse(req.postData() ?? "")].flat();
    return req.method() === "POST" && calls.length > 0 && calls.every(call => mayRead(call?.method));
  } catch { return false; }
}

const forks = new Map([["/rpc/amoy", "Amoy"], ["/rpc/sepolia", "Ethereum"]]);

/** A search signs and sends nothing. Any wallet request, even a passive one, or any write stops the run. The bells' login has its own wallet. */
export function noActions(sites: string, stop: (error: Error) => void, doing = "during a search") {
  const seen = { wallet: 0, sends: 0 };
  return {
    wallet(): never {
      seen.wallet++;
      const error = Error("Wallet request " + doing);
      stop(error);
      throw error;
    },
    reads(req: Pick<Request, "method" | "postData">, url: URL) {
      // The path of a fork says nothing of what the request does there.
      if (tradeRead(sites, req.method(), url) && (!forks.has(url.pathname) || onlyReads(req))) return true;
      seen.sends++;
      stop(Error("Write " + doing));
      return false;
    },
    finish() {
      console.log("Refused wallet requests", seen.wallet, "writes", seen.sends);
      if (seen.wallet || seen.sends) throw Error("The page asked for an action " + doing);
    },
  };
}

/** The one read that the search's steps make outside the browser. */
export function listedOnly(sites: string): typeof fetch {
  const send = globalThis.fetch;
  return async (input, init) => {
    if (input !== sites + "/shop-api/v1/items?" + LISTED || (init?.method ?? "GET") !== "GET" || init?.body)
      throw Error("Unexpected read during a search");
    return send(input, { ...init, redirect: "error" });
  };
}

/** The market pages' own Ethereum node. The transfer page asks it whether the address is a contract there. */
export const publicEthereum = "https://ethereum-sepolia-rpc.publicnode.com";

/** The public nodes that the Shop's pages read by default, each with the local one that answers instead. */
export const localNodes = [[DEFAULT_RPC[80002], "/rpc/amoy"], [DEFAULT_RPC[11155111], "/rpc/sepolia"],
  [publicEthereum, "/rpc/sepolia"],
  [new URL("/polygon", DEFAULT_RPC[80002]).href, "/rpc/polygon"]];

/** Runs in the page: a POST to one of these exact addresses goes to the local node, and each one meant for `counted` is told. */
export function askLocally({ nodes, counted }: { nodes: string[][]; counted: string }) {
  const fetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = init?.method === "POST" ? nodes.find(([target]) => target === url)?.[1] : undefined;
    if (path && url === counted) void (window as unknown as { __e2eEthereum(): Promise<void> }).__e2eEthereum();
    return fetch(path ?? input, init);
  };
}

/** What the search left out. The catalogue has both items, so neither an empty list nor a whole one passes. */
export function leftOut(collection: string, listed: { contractAddress: string; itemId: string; name: string }[], suggested: string[], shown: string[]) {
  const key = (id: string) => collection.toLowerCase() + "/" + id;
  const [found, other] = [...listed].sort((a, b) => a.itemId.localeCompare(b.itemId));
  if (listed.length !== 2 || [found, other].some((r, i) => r.contractAddress.toLowerCase() + "/" + r.itemId !== key(String(i))))
    throw Error("The catalogue doesn't have exactly the two local items");
  if (!suggested.some(text => text.includes(found.name)) || suggested.some(text => text.includes(other.name)))
    throw Error("The search suggested the wrong items");
  if (shown.length !== 1 || shown[0].toLowerCase() !== key("0")) throw Error("The search listed the wrong items");
}

// Request events include redirects that routing alone does not see. An exact login candidate
// remains outstanding until the existing local email handler validates and fulfills it.
export function browserTraffic(sites: string, refuse: () => void) {
  const denied = new WeakSet<Request>();
  const pending = new Map<Request, keyof typeof simulated>();
  const handled = new WeakSet<Request>();
  const simulated = { initiateOptions: 0, initiatePost: 0, completeOptions: 0, completePost: 0 };
  const attempts = { image: 0, font: 0, document: 0, fetch: 0, other: 0, socket: 0, serviceWorker: 0 };
  let external = 0;
  function block(kind: keyof typeof attempts) {
    attempts[kind]++;
    refuse();
  }
  function outside(req: Request) {
    if (denied.has(req)) return;
    denied.add(req);
    pending.delete(req);
    const kind = req.resourceType?.();
    block(kind === "image" || kind === "font" || kind === "document" || kind === "fetch" ? kind : "other");
  }
  function inspect(req: Request, login: boolean) {
    const url = new URL(req.url());
    if (url.origin === sites && !url.username && !url.password) return true;
    if (login && (req.url() === initiate || req.url() === complete) && !req.redirectedFrom() &&
        (req.method() === "OPTIONS" || req.method() === "POST")) {
      const first = req.url() === initiate;
      pending.set(req, req.method() === "POST" ? (first ? "initiatePost" : "completePost") :
        (first ? "initiateOptions" : "completeOptions"));
      return true;
    }
    outside(req);
    return false;
  }
  return {
    inspect, block, outside,
    intercept(req: Request) {
      if (pending.has(req)) handled.add(req);
    },
    fulfilled(req: Request) {
      const kind = pending.get(req);
      if (kind) { simulated[kind]++; pending.delete(req); }
    },
    response(req: Request) {
      if (new URL(req.url()).origin !== sites && !handled.has(req)) { external++; outside(req); }
    },
    finish() {
      for (const req of pending.keys()) outside(req);
      const total = Object.values(attempts).reduce((a, b) => a + b, 0);
      console.log("Outside browser attempts", total, attempts, "external responses", external, "simulated login", simulated);
    },
  };
}

export async function visit(life: Lifetime, store: Store, port: number, progress: (step: number) => void, login?: LocalSession, run?: TradeRun, looking = false,
    bells?: () => StoredNotice[]) {
  if (looking && (store.gate || login || run)) throw Error("A search can't have a relay");
  if (bells && (looking || login || run || !store.gate)) throw Error("The bells need a finished sale");
  const quiet = looking || bells ? noActions("https://127.0.0.1:" + port, error => { store.gate?.refuse(); life.abort(error); },
    bells && "while reading the bells") : undefined;
  const evidence: TradeEvidence = { answered: 0, ethereum: 0 };
  const trade = run && tradeJourney(store, port, run, evidence);
  const sites = "https://127.0.0.1:" + port;
  const root = store.root;
  const cert = new X509Certificate(login ? laneCertificate(store, port) : readFileSync(root + "/cert"));
  const pin = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const executablePath = root + "/browser";
  const inside = walled();
  writeFileSync(executablePath, '#!/bin/sh\nexec ' + (inside ? "" : '/usr/bin/sandbox-exec -p "$POLICY" ') + '"$CHROME" "$@"\n', { mode: 0o700 });
  if (inside) console.log("Chromium sandbox: off, outer wall only");
  const opening = chromium.launch({ executablePath, chromiumSandbox: false, handleSIGINT: false, handleSIGTERM: false,
    env: { HOME: root, CHROME: chromium.executablePath(), POLICY: inside ? "" : profile(port), PATH: process.env.PATH! },
    args: ["--disable-background-networking", "--disable-component-update", "--disable-extensions",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-sync", "--disable-quic", "--disable-domain-reliability", "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--ignore-certificate-errors-spki-list=" + pin] });
  let late: Error | undefined;
  const traffic = browserTraffic(sites, () => {
    store.gate?.refuse();
    const error = Error("Outside browser request");
    if (life.closing) late ??= error;
    life.abort(error);
  });
  life.own(async () => {
    if (evidence.onStop) {
      store.gate?.refuse();
      await evidence.onStop().catch(() => {});
    }
    try { await (await opening).close(); }
    finally {
      traffic.finish();
      console.log("Public Ethereum node requests sent to the local fork ×" + evidence.ethereum);
      if (!login) console.log("Polygon MANA balance reads answered locally ×" + evidence.answered);
    }
    if (late) throw late;
  });
  const browser = await opening;
  browser.on("disconnected", () => life.abort(Error("Browser stopped")));
  async function open(who: "a" | "b") {
    const context = await browser.newContext({ serviceWorkers: "block" });
    const simulated = who === "b" && !!login;
    context.on("request", req => traffic.inspect(req, simulated));
    context.on("response", res => traffic.response(res.request()));
    context.on("serviceworker", () => traffic.block("serviceWorker"));
    await context.routeWebSocket("**/*", socket => {
      traffic.block("socket");
      void socket.close();
    });
    const page = await context.newPage();
    let purchasing = false;
    const email = who === "b" ? login?.connect(page, () => purchasing) : undefined;
    await context.route("**/*", async route => {
      const req = route.request();
      if (!traffic.inspect(req, simulated)) return route.abort().catch(() => {});
      const url = new URL(req.url());
      if (!login && url.pathname.startsWith("/rpc/polygon")) {
        try {
          const json = walletBalance(req, page, sites, store.lane.actors[who].address, signer.signed());
          await route.fulfill({ json });
          evidence.answered++;
          return;
        } catch (cause) {
          store.gate?.refuse();
          const error = cause instanceof ReadFailure ? cause : new ReadFailure("browser balance", "reply");
          if (life.closing) late ??= error;
          life.abort(error);
          return route.abort().catch(() => {});
        }
      }
      if (quiet && !quiet.reads(req, url)) return route.abort().catch(() => {});
      const fork = forks.get(url.pathname);
      if (fork && !onlyReads(req)) {
        store.gate?.refuse();
        life.abort(Error("Write to the local " + fork + " fork"));
        return route.abort().catch(() => {});
      }
      if (trade) {
        try {
          if (await trade.intercept(who, page, purchasing, route)) return;
        } catch (error) {
          store.gate?.refuse(error);
          life.abort(Error("Local trade request refused"));
          return route.abort().catch(() => {});
        }
      }
      if (login) {
        try {
          if (url.username || url.password) throw Error();
          if (email && (url.origin !== sites || url.pathname === "/internal/thirdweb-sign")) {
            traffic.intercept(req);
            if (await email.handle(route)) {
              traffic.fulfilled(req);
              return;
            }
          }
          if (url.origin !== sites || url.pathname === "/internal/thirdweb-sign" ||
              (url.pathname === "/rpc/polygon" && (!email || route.request().frame() !== page.mainFrame())))
            throw Error();
        } catch {
          if (url.origin !== sites) {
            traffic.outside(req);
            return route.abort().catch(() => {});
          }
          store.gate?.refuse();
          life.abort(Error("Unexpected local request"));
          return route.abort().catch(() => {});
        }
      }
      if (store.inboxes && url.pathname === relayPath &&
          (who !== "b" || !purchasing || url.origin !== sites || route.request().frame() !== page.mainFrame())) {
        store.gate?.refuse();
        life.abort(Error("Unexpected relay source"));
        return route.abort();
      }
      if (url.origin === sites && !url.username && !url.password) return route.continue();
      traffic.outside(req);
      return route.abort();
    });
    const signer = loginOnly(store.lane.actors[who]);
    if (!email) await page.exposeBinding("__e2eWallet", async ({ frame }, { method, params }) => {
      if (looking) return quiet!.wallet();
      try {
        const url = new URL(frame.url());
        if (frame !== page.mainFrame() || url.origin !== sites) throw Error();
        if (trade && method === "eth_signTypedData_v4") {
          return { result: await trade.ask(who, url.href, purchasing && signer.signed(), params) };
        }
        if (!trade && who === "b" && purchasing && signer.signed() && method === "eth_signTypedData_v4" &&
            url.pathname === "/shop/item/" + store.collection + "/0" && store.gate)
          return { result: await store.gate.ask(port, params) };
        return { result: await signer.ask(url.pathname === "/auth/login", method, params) };
      } catch (error) {
        store.gate?.refuse(error);
        // Here the bells count what the wallet refused. A search stopped above.
        quiet?.wallet();
        life.abort(Error("Wallet refused a request"));
        throw Error("Refused");
      }
    });
    if (!email) await page.addInitScript(PAGE_PROVIDER);
    // Production bundles omit the development RPC override.
    await page.exposeBinding("__e2eEthereum", () => { evidence.ethereum++; });
    await page.addInitScript(askLocally, { nodes: localNodes, counted: publicEthereum });
    return { page, context, signer: email ?? signer, mail: email?.mail, enable(value: boolean) { purchasing = value; } };
  }
  if (bells) {
    await bellJourney(store, port, await open("a"), await open("b"), bells, progress);
    quiet!.finish();
    return;
  }
  if (store.inboxes) {
    if (trade) await trade.run(await open("a"), await open("b"), progress);
    else await purchaseJourney(store, port, await open("a"), await open("b"), progress, login?.reads);
    return;
  }
  const { page, context, signer } = await open("a");
  const c = { a: { page, name: "A", wallet: signer.wallet }, sites, gas: false,
    item: { contract: store.collection, itemId: "0" } } as Context;
  const steps = (looking ? LOOKING.find(test => test.id === "UC-35a") : BUY_NEW.find(test => test.id === "UC-01h"))!.steps(c);
  const tools = { async shot() {}, async screen() {} } as unknown as StepTools;
  let suggested: string[] = [];
  const previous = getCACertificates(), original = globalThis.fetch;
  if (looking) {
    setDefaultCACertificates([readFileSync(root + "/cert", "utf8")]);
    globalThis.fetch = listedOnly(sites);
  }
  try {
    for (const [index, step] of steps.entries()) {
      await store.verify();
      progress(index + 1);
      console.log(step.name);
      await step.run(tools);
      if (looking && !index) suggested = await page.getByTestId("search-panel").getByRole("option").allInnerTexts();
    }
    if (looking) {
      const shown = await cards(c.a);
      leftOut(store.collection, await catalogue(sites, LISTED), suggested, shown.map(card => card.item));
      console.log("The search shows its item and leaves the other one out");
    }
  } finally {
    globalThis.fetch = original;
    setDefaultCACertificates(previous);
  }
  if (signer.signed() === looking || steps.length !== 3) throw Error(looking ? "Unexpected login" : "Incomplete login");
  await context.close();
  quiet?.finish();
}
