import type { APIResponse, Page, Route } from "playwright-core";
import { emailHandlers, noRedirect, requestKind, sdkFrame } from "./email-gate.mts";
import { bindTestOrder, chargesNobody } from "./card.mts";
import { routes, type AmoyGuard } from "./amoy-guard.mts";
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

// The pay page belongs to the single test order returned for this run. No redirect is followed by the driver.
export async function protectAmoy(page: Page, t: Pins, gate: AmoyGuard, visitor = false) {
  const { origin } = t;
  const context = page.context();
  const handlers = emailHandlers();
  let closing = false, entered = false;
  const refuse = () => gate.stop("unexpected window");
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
    const once = (body?: unknown) => route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 60_000,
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
        const response = await once();
        noRedirect(response.status());
        return route.fulfill({ response });
      }
    }
    if (method === "GET" && url.origin + url.pathname === frame) {
      need(await sdkFrame(req, page, origin));
      return abort();
    }
    if (method === "GET" && !top && url.origin === origin && url.pathname === "/avatar-preview/") return abort();
    if (url.href === "https://c.thirdweb.com/event") return abort();
    need(top && (here.origin === origin || back || here.href === "about:blank" && nav && url.origin === origin));
    if (method === "GET" && !nav && thumbnail(url))
      return !closing && req.resourceType() === "image" ? sendImage(route, url).catch(abort) : abort();
    let body: Fields | undefined;
    if (method === "POST") body = JSON.parse(req.postData()!);
    const write = actionPath(origin, url, method);
    if (write) {
      need(!closing && !visitor && !nav && here.origin === origin && body &&
        /^application\/json(?:;|$)/i.test(req.headers()["content-type"] ?? ""));
      let response: APIResponse | undefined;
      let delivery: Promise<void> | undefined;
      await gate.post(write, body, async () => {
        need(!gate.dry && !closing && new URL(page.url()).origin === origin && context.pages().length === 1);
        response = await once(body);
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
    if (!extra && !["read", "preflight", "page", "public"].includes(kind)) {
      if (method === "GET" && !nav && !/thirdweb|wallet|transactions|relay|sign/i.test(url.href)) return abort();
      throw new Error();
    }
    const response = await once(body).catch(() => null);
    if (!response) return abort();
    noRedirect(response.status());
    if (closing) return abort();
    if (!visitor && response.ok() && url.origin === origin && url.pathname.startsWith("/shop-api/v1/pack-orders/"))
      gate.order(url.pathname, await response.json() as Fields);
    if (!visitor && response.ok() && url.origin === origin &&
        url.pathname.toLowerCase() === "/shop-api/v1/users/" + t.account.toLowerCase() + "/credits") gate.balance(await response.json());
    return route.fulfill({ response }).catch(() => {});
  };
  await context.route("**/*", route => handlers.track(handle(route).catch(async error => {
    const host = new URL(route.request().url()).hostname;
    const safeHost = /^[a-z0-9.-]{1,120}$/.test(host) && !/[a-z\d-]{32}|\d{6}/i.test(host);
    gate.stop(error instanceof Refused && error.message !== "email-amoy-refused" ? error.message :
      "unknown request to " + (safeHost ? host : "external host"));
    await route.abort().catch(() => {});
  })));
  return async () => {
    closing = true;
    try { await context.close(); }
    finally { await handlers.drain(); }
  };
}
