import type { APIResponse, Page, Request, Route } from "playwright-core";
import { emailHandlers, noRedirect, PREVIEW, refusedReadOnly, requestKind, sdkFrame } from "./email-gate.mts";
import { RELAY_MS } from "./actor.mts";
import { bindTestOrder, chargesNobody } from "./card.mts";
import { ClosingWindows, routes, type AmoyGuard } from "./amoy-guard.mts";
import { Refused, requireAmoy as need } from "./amoy-limits.mts";
import type { Pins } from "./amoy-chain.mts";
import type { Fields } from "./amoy-intent.mts";

export function actionPath(origin: string, url: URL, method: string) {
  return method === "POST" && url.href === origin + url.pathname &&
    Object.values(routes).includes(url.pathname) ? url.pathname : undefined;
}

const stripe = new Set(["checkout.stripe.com", "js.stripe.com", "api.stripe.com", "m.stripe.com", "m.stripe.network", "b.stripecdn.com"]);
const frame = "https://embedded-wallet.thirdweb.com/sdk/2022-08-12/embedded-wallet";

export function stripeRequest(checkout: URL, url: URL, topNavigation: boolean, post: string | Buffer) {
  need(!topNavigation && !chargesNobody(url), "checkout destination");
  // IDs are ASCII. Decode valid octets independently so arbitrary bytes and stray percent signs are harmless.
  for (const raw of [url.href, post.toString("latin1")]) {
    const decoded = raw.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    for (const text of [raw, decoded]) {
      need(!/(?:cs|pk|sk)_live_/i.test(text), "checkout destination");
      for (const id of text.match(/cs_test_[a-zA-Z0-9]+/g) ?? [])
        need(checkout.pathname.endsWith("/" + id), "checkout order");
    }
  }
  return url.protocol === "https:" && !url.port && stripe.has(url.hostname) ? "forward" : "abort";
}

// Fetch the public thumbnail independently of the signed-in browser and discard all response headers.
function thumbnail(url: URL) {
  const match = /^https:\/\/peer\.decentraland\.(zone|org)\/lambdas\/collections\/contents\/urn:decentraland:(amoy|matic):collections-v2:0x[\da-fA-F]{40}:\d{1,78}\/thumbnail$/.exec(url.href);
  return match && (match[1] === "zone") === (match[2] === "amoy") ||
    /^https:\/\/peer\.decentraland\.zone\/lambdas\/collections\/contents\/[a-zA-Z0-9]{32,100}\/thumbnail$/.test(url.href);
}

async function sendImage(route: Route, url: URL) {
  const image = await fetch(url.href, { method: "GET", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000) });
  const contentType = image.headers.get("content-type")?.split(";")[0];
  if (image.status !== 200 || !contentType || !/^image\/(?:png|jpeg|webp|avif|gif)$/i.test(contentType)) {
    await image.body?.cancel();
    return route.abort();
  }
  return route.fulfill({ status: 200, contentType, body: Buffer.from(await image.arrayBuffer()) });
}

// Diagnostic labels only. Never copy a path segment, a request body or a browser error into a step.
const shopReadNames = [
  "creators/search", "orders/open-by-items", "owners/top", "sales/summary", "sales/royalties", "rates/mana-usd",
  "unified", "shop", "legacy", "trending", "suggest", "importable", "catalog", "owners",
  "activity", "bids", "categories", "coupons", "favorites", "land", "lists", "rankings", "rentals-listings",
  "rentals", "rental-listings/prices", "stats", "tags", "trendings", "volume", "wearables", "trades-mirror",
  "payments/balance", "payments/config", "payments/nonce", "indexes", "cancelled-trades", "mana/transfers",
  "picks", "outfits/all", "outfits/thumbnails", "outfits", "campaign-images", "campaign-collections", "notify-requests", "names/credit-route", "transak/orders",
  "item-listings", "token-resale", "items", "creators", "related", "suggested", "contracts", "collections",
  "accounts", "assets", "nfts", "orders", "prices", "profiles", "sales", "store", "stores", "tokens", "trades",
  "packs", "credit-packs", "pack-orders", "credit-authorizations", "users", "reported-tokens", "campaigns",
] as const;
const userReadNames = [
  "credit-orders", "purchases", "status", "wearables", "wearables/grouped", "wearables/urn-token",
  "emotes", "emotes/grouped", "emotes/urn-token", "names", "names/names-only",
] as const;
function readName(req: Request, origin: string) {
  const { origin: site, pathname } = new URL(req.url());
  if (site !== origin) return;
  if (pathname === "/shop-api/v1/purchase-offers") return "purchase-offers";
  if (pathname === "/shop-api/v1/profiles/faces") return "profile faces";
  if (pathname === "/content/entities/active") return "active entities";
  if (pathname === "/credits/prices/quote") return "Credits quote";
  if (pathname === "/rpc/amoy" || pathname === "/rpc/sepolia" || pathname === "/rpc/ethereum" || pathname === "/rpc/polygon") return "chain read";
  if (req.method() !== "GET" && req.method() !== "HEAD") return;
  if (pathname === "/internal/creators-speed-probe") return "creators-speed-probe";
  if (/^\/camera-reel\/api\/wearables\/[^/]+\/images$/.test(pathname)) return "camera-reel";
  if (pathname.startsWith("/builder-api/v1/items/")) return "builder items";
  if (/^\/shop-api\/v1\/pack-orders\/[^/]+\/cancel-return$/.test(pathname)) return "pack order cancellation";
  const user = /^\/shop-api\/v1\/users\/[^/]+\/(.+)$/.exec(pathname);
  if (user) return user[1] === "credits" ? "Credits balance" : userReadNames.find(name => name === user[1]) ?? "users";
  const api = /^\/shop-api\/v[123]\/(?:catalog\/)?(.+)$/.exec(pathname);
  if (api) return shopReadNames.find(name => api[1] === name || api[1].startsWith(name + "/")) ?? "other Shop read";
}
export type ReadFailed = (name: NonNullable<ReturnType<typeof readName>>, outcome: number | "no answer" | "stopped by the guard") => void;

// The pay page belongs to the single test order returned for this run. No redirect is followed by the driver.
export async function protectAmoy(page: Page, t: Pins, gate: AmoyGuard, visitor = false, report?: ReadFailed) {
  const { origin } = t;
  const context = page.context();
  const handlers = emailHandlers();
  let closing = false, entered = false;
  const refuse = () => gate.stop("unexpected window");
  const reported = new WeakSet<Request>();
  function failed(req: Request, outcome: Parameters<ReadFailed>[1]) {
    if (!report || reported.has(req)) return;
    const name = readName(req, origin);
    if (!name) return;
    reported.add(req);
    report(name, outcome);
  }
  context.on("requestfailed", req => failed(req, "no answer"));
  context.on("page", refuse);
  await context.routeWebSocket("**/*", socket => socket.close());
  const handle = async (route: Route) => {
    const req = route.request();
    const method = req.method();
    const top = req.frame() === page.mainFrame();
    const url = new URL(req.url());
    const here = new URL(page.url());
    const nav = req.isNavigationRequest();
    const abort = () => route.abort().catch(() => {});
    const once = (body?: unknown, timeout = 60_000) => route.fetch({ maxRedirects: 0, maxRetries: 0, timeout,
      ...(body === undefined ? {} : { postData: JSON.stringify(body) }) });
    need(!url.username && !url.password && gate.active() && req.frame().page() === page);
    const order = !visitor && gate.checkout();
    const checkout = order && new URL(order);
    const onCard = checkout && here.origin === checkout.origin && here.pathname === checkout.pathname;
    if (checkout && top && nav && chargesNobody(url)) {
      need(!entered && method === "GET" && url.origin === checkout.origin && url.pathname === checkout.pathname && url.search === checkout.search);
      entered = true;
      const response = await once();
      need(response.ok());
      return route.fulfill({ response });
    }
    const back = onCard && top && nav && method === "GET" && gate.returnsTo(url);
    if (onCard) {
      const decision = stripeRequest(checkout, url, top && nav && !back, req.postDataBuffer() ?? "");
      if (!back) {
        if (decision === "abort") return abort();
        // Stripe's page makes background requests of its own. Losing one ends that request alone.
        const response = await once().catch(() => null);
        if (!response) return abort();
        noRedirect(response.status());
        return route.fulfill({ response }).catch(() => {});
      }
    }
    if (method === "GET" && url.origin + url.pathname === frame) {
      need(await sdkFrame(req, page, origin));
      return abort();
    }
    // The 3D preview, and the one that the page falls back to without it. Neither is needed here, and neither loads.
    if (method === "GET" && !top && (url.origin === origin && url.pathname === "/avatar-preview/"
      || nav && here.origin === origin && url.origin === PREVIEW)) return abort();
    if (url.href === "https://c.thirdweb.com/event") return abort();
    need(top && (here.origin === origin || back || here.href === "about:blank" && nav && url.origin === origin));
    if (method === "GET" && !nav && thumbnail(url))
      return !closing && req.resourceType() === "image" ? sendImage(route, url).catch(abort) : abort();
    let body: Fields | undefined;
    if (method === "POST") body = JSON.parse(req.postData()!);
    const write = actionPath(origin, url, method);
    if (write) {
      // The gate has answered for all that it let out. A late one never leaves, and the run's result stands.
      if (closing) return abort();
      need(!visitor && !nav && here.origin === origin && body &&
        /^application\/json(?:;|$)/i.test(req.headers()["content-type"] ?? ""));
      let response: APIResponse | undefined;
      let delivery: Promise<void> | undefined;
      await gate.post(write, body, async () => {
        need(!gate.dry && !closing && new URL(page.url()).origin === origin && context.pages().length === 1);
        response = await once(body, write === routes.relay ? RELAY_MS : undefined);
        noRedirect(response.status());
        return { status: response.status(), body: await response.json() as Fields };
      }, () => {
        delivery = route.fulfill({ response }).catch(() => gate.stop("relay reply delivery"));
      });
      if (delivery) return delivery;
      if (write === routes.pack) {
        bindTestOrder(page, origin, gate.checkout()!);
        gate.bound();
      }
      need(response && gate.active());
      return route.fulfill({ response });
    }

    if (url.pathname === "/content/entities/active" && method === "POST") {
      need(body && Object.keys(body).length === 1 && Array.isArray(body.pointers) && body.pointers.length > 0 && body.pointers.length <= 100 &&
        body.pointers.every(p => typeof p === "string" && p.length > 0 && p.length <= 512));
    }
    // Optional preview metadata. Keep it off the wire in a paid window.
    if (url.href === "https://peer.decentraland.zone/content/entities/active" &&
        (method === "OPTIONS" || method === "POST")) return abort();
    const kind = requestKind(url, origin, method, body, "amoy-relay", req.resourceType());
    if (nav) need(kind === "page" && method === "GET");
    const extra = url.origin === origin && (method === "GET" && /^\/shop-api\/v1\/(?:packs|credit-packs|pack-orders\/[\w-]+|credit-authorizations\/0x[\da-f]{64})$/.test(url.pathname)
      || method === "POST" && url.href === origin + "/credits/prices/quote");
    if (!nav && method === "POST" && kind === "deny" && refusedReadOnly(url, method, body)) return abort();
    if (!extra && !["read", "preflight", "page", "public"].includes(kind)) {
      if (method === "GET" && !nav && !/thirdweb|wallet|transactions|relay|sign/i.test(url.href)) {
        failed(req, "stopped by the guard");
        return abort();
      }
      throw new Error();
    }
    const response = await once(body).catch(() => null);
    if (response) {
      const status = response.status();
      if (status < 200 || status >= 300) failed(req, status);
      noRedirect(status);
    }
    if (!response || closing) {
      failed(req, "no answer");
      return abort();
    }
    const packOrder = url.pathname.startsWith("/shop-api/v1/pack-orders/");
    if (!visitor && response.ok() && url.origin === origin &&
        (packOrder || url.pathname.toLowerCase() === "/shop-api/v1/users/" + t.account.toLowerCase() + "/credits")) {
      const value = await response.json().catch((error: unknown) => {
        if (closing) return;
        throw error;
      }) as Fields;
      // The windows closed over a read that was already allowed.
      if (closing && !value) return abort();
      if (packOrder) gate.order(url.pathname, value);
      else gate.balance(value);
    }
    return route.fulfill({ response }).catch(() => failed(req, "no answer"));
  };
  await context.route("**/*", route => handlers.track(handle(route).catch(async error => {
    if (error instanceof ClosingWindows) return route.abort().catch(() => {});
    failed(route.request(), "stopped by the guard");
    const { hostname: host, origin: site } = new URL(route.request().url());
    const safeHost = /^[a-z0-9.-]{1,120}$/.test(host) && !/[a-z\d-]{32}|\d{6}/i.test(host);
    gate.stop(error instanceof Refused && error.message !== "email-amoy-refused" ? error.message :
      "unknown request to " + (site === origin ? "Shop" : safeHost ? host : "external host"));
    await route.abort().catch(() => {});
  })));
  return async () => {
    closing = true;
    try { await context.close(); }
    finally { await handlers.drain(); }
  };
}
