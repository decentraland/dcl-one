// One wallet in its own browser context: the page, the testnet wallet behind it, and what both sent. Shared by the
// local journey and the scenarios against a deployed testnet site.
import type { Browser, BrowserContext, Page, Request as PageRequest } from "playwright-core";
import type { Hex } from "viem";
import { polygonAmoy } from "viem/chains";
import { protectEmail, type EmailGuard } from "./email-gate.mts";
import { SEPOLIA } from "./places.mts";
import { guarded } from "./browser.mts";
import { issued } from "./credits.mts";
import { givesCode, signsByEmail, type EmailAccount, type Mail } from "./email.mts";
import { untraced, type StepTools } from "./evidence.mts";
import { observers } from "./timing-views.mts";
import { checkedRelay } from "./relay-access.mts";
import { READS } from "./wallet.mts";
import { listenToBell } from "./notifications.mts";
import { maskAddresses } from "./report.mts";
import { answer, PAGE_PROVIDER, testnetWallet, type TestnetWallet } from "./wallet.mts";

/** The relay may still be sending a call this long: its status checks, the first read of its accounts and its margin
 * (`relay_send_ceiling` in services/catalyst/shop/src/evm/mod.rs). A shorter wait can lose the hash of a sent payment. */
export const RELAY_MS = 210_000;

/** One answer of the Shop's relay: the hash of the call it sent, or none when it refused, and then what it said. */
export type RelayAnswer = { notSent?: boolean; status: number; hash: Hex | null; unconfirmed?: Hex; message?: string; code?: string };
/** Why the relay takes no more calls for now, from what it answered, or null. A wallet asked to pay for them all is no failure of the Shop. */
export function relayFull(actors: Pick<Actor, "name" | "relay">[]): string | null {
  for (const { name, relay } of actors) {
    if (relay.some((r) => r.code === "quota_reached")) return `the relay takes no more calls from ${name} until some of its last 24 hours' are a day old`;
    if (relay.some((r) => r.code === "relay_budget_spent")) return "the relay takes no more free calls from anybody until some of the last 24 hours' are a day old";
  }
  return null;
}
/** `mail`: it signs in by email, with no wallet. `filmedFrom`: when its page opened, which is where its video starts. `cut`: what its page tried to send that a wallet
 * that holds never signed, and that was cut off. `relayed`: what became of each call that its page gave the relay. `losesWallet`: from the
 * next page that it opens, its browser has no wallet, and keeps the rest. */
export type Actor = {
  relayReply?: (request: PageRequest) => (status: number, body: unknown) => void;
  inTransferTab?: <T>(use: (tab: Page) => Promise<T>) => Promise<T>; drainPayments?: () => Promise<void>; finishEmail?: (() => Promise<void>) & { closing?(): void }; checkLogin?: () => void; loginStatus?: () => number | undefined; name: string; wallet: TestnetWallet; context: BrowserContext; page: Page; relay: RelayAnswer[]; relayed: Promise<Relayed>[]; cut: string[]; filmedFrom: number; mail?: Mail; losesWallet?: () => Promise<void>; useWallet?: (next: TestnetWallet) => void };
/** The transaction that the relay sent for a call, "none" when it said that it sent nothing, or null when nobody can tell. */
type Relayed = Hex | "none" | null;

/** A timeout can identify a transaction without confirming submission. */
export function timeoutHash(status: number, message: unknown): Hex | undefined {
  if (status !== 504 || typeof message !== "string") return;
  return message.match(/\btransaction\s+(0x[\da-f]{64})\b/i)?.[1] as Hex | undefined;
}

function recordReply(wallet: TestnetWallet, answer: RelayAnswer) {
  if (answer.hash) wallet.onDispatched?.(answer.hash, "relay");
  else if (answer.unconfirmed) wallet.onDispatched?.(answer.unconfirmed, "unconfirmed");
}

function result(status: number, body: unknown): RelayAnswer {
  const { txHash, message, code, ok, not_sent } = (body ?? {}) as Record<string, unknown>;
  const hash = typeof txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(txHash) ? txHash as Hex : undefined;
  if (status === 504) {
    const unconfirmed = hash ?? timeoutHash(status, message);
    if (unconfirmed) return { status, hash: null, unconfirmed };
  }
  if (hash) return { status, hash };
  // A throttle can precede lookup of an earlier submission. Only the relay's own fields can release a wallet
  // fallback or a cleanup payment. Its message is for people: a definite refusal may say "in flight" or "broadcast".
  const fields = Object.entries((body ?? {}) as Record<string, unknown>);
  const notSent = status >= 400 && status < 600 && ok === false && not_sent === true && fields.every(([key, value]) => {
    if (key === "ok") return value === false;
    if (key === "not_sent") return true;
    if (!["code", "error", "reason", "message", "expectedNonce", "signedNonce", "quota", "retryAt"].includes(key)) return false;
    if (typeof value === "number") return key === "quota" || key === "retryAt" || key.endsWith("Nonce");
    return typeof value === "string" && !/0x[\da-f]{64}|relay_(?:in_flight|unknown)/i.test(value);
  });
  return { status, hash: null, ...(notSent ? { notSent } : {}), ...(typeof message === "string" ? { message } : {}), ...(typeof code === "string" ? { code } : {}) };
}

const outcome = (r: RelayAnswer): Relayed => r.hash ?? (r.notSent ? "none" : null);

/** An isolated page forwards one request itself, and says what came back, or a status of 0 when nothing did. Closing the
 * windows waits for it. */
export function forwarding(a: Pick<Actor, "relayed" | "wallet">) {
  let settle!: (became: Relayed) => void;
  a.relayed.push(new Promise<Relayed>(done => { settle = done; }));
  return (status: number, body: unknown) => {
    const answer = result(status, body);
    settle(outcome(answer));
    recordReply(a.wallet, answer);
  };
}

/** The Credits line for the signed salt and the observed mint have agreed on this hash. */
export async function matchedMint(a: Pick<Actor, "relayed">, before: number, hash: Hex) {
  if (a.relayed.length !== before + 1) throw new Error("The purchase did not make exactly one relay request");
  const answer = await Promise.race([a.relayed[before]!, Promise.resolve(null)]);
  if (answer !== null && answer.toLowerCase() !== hash.toLowerCase()) throw new Error("The relay and the mint disagree");
  a.relayed[before] = Promise.resolve(hash);
}

/** Every transaction of `a`'s window, by its wallet or by the relay for it, once each request has its answer or `ms` are
 * over. Null: one that may have gone out, and nobody knows. */
export async function allSent(a: Pick<Actor, "wallet" | "relayed">, ms: number): Promise<(Hex | null)[]> {
  const { wallet, relay } = await submissions(a, ms);
  return [...wallet, ...relay];
}

export async function submissions(a: Pick<Actor, "wallet" | "relayed">, ms: number) {
  let timer: NodeJS.Timeout;
  const over = new Promise<null>((done) => (timer = setTimeout(done, ms, null)));
  const [asked, relayed] = await Promise.all([Promise.all(a.wallet.wanted.map((w) => Promise.race([w.answered.then(() => "answered"), over]))), Promise.all((a.relayed ?? []).map((r) => Promise.race([r, over])))]);
  clearTimeout(timer!);
  return {
    wallet: [...a.wallet.sent, ...Array.from({ length: a.wallet.lost }, () => null), ...asked.filter(x => x === null)],
    relay: relayed.filter(r => r !== "none"),
  };
}

/** The transactions `a` causes from now on, sent by its wallet or by the relay for it. */
export function sentFromNow(a: Actor): () => Hex[] {
  const [sent, relay] = [a.wallet.sent.length, a.relay.length];
  return () => [...a.wallet.sent.slice(sent), ...a.relay.slice(relay).flatMap((r) => (r.hash ? [r.hash] : []))];
}

/** A call for the relay carries its signature whole, or in its two halves, one after the other. */
const gotBy = ({ got }: { got: string[] }, signature: Hex) => got.some((data) => data.toLowerCase().includes(signature.slice(2, 130).toLowerCase()));
/** What got out of windows that may send nothing, or null: something their wallets signed or sent, or that a page tried to,
 * or a call signed for a stand-in of the relay that the stand-in never got. */
export function leaked(actors: Pick<Actor, "name" | "wallet" | "cut">[]): string | null {
  const found = actors.flatMap(({ name, wallet, cut }) => [
    ...wallet.bound.map((a) => `${name}'s wallet agreed ${a.what}`),
    ...cut.map((path) => `${name}'s page tried to send to ${path}`),
    ...(wallet.standIn?.signed.some((s) => !gotBy(wallet.standIn!, s)) ? [`${name}'s wallet signed a call that the relay's stand-in never got`] : []),
  ]);
  return found.length ? found.join("; ") : null;
}

/** Where a signed call goes to the relay, what a wallet signs goes to the Shop, a purchase or a publication takes its Credits,
 * and a pack of them is ordered. */
const SENDS = /\/(transactions|trades|rentals-listings|coupons|pack-orders|credit-authorizations(\/(batch|publication))?|credits\/(authorize(\/batch)?|authorize-publication))$/;
/** Where a page asks the site for the credit of a purchase. */
const GIVES_CREDIT = /^\/(shop-api\/v1\/credit-authorizations|credits\/credits\/authorize)(\/batch)?$/;

export const VIEWPORT = { width: 1440, height: 900 };

/** `mail`: with one, it signs in by email, as `account` once that is known; `signedIn`: its window already is. */
export async function openActor(
  browser: Browser,
  opts: { transferCase?: string; originalPageOnly?: boolean; singlePage?: boolean; privateWindow?: boolean; inWorld?: boolean; emailGuard?: EmailGuard; transport?: Parameters<typeof testnetWallet>[0]["transport"]; name: string; key?: Hex; mail?: Mail; account?: EmailAccount; signedIn?: boolean; chainId?: number; allowedTo: string[] | Record<number, string[]>; sites: string; initScript?: string; videoDir?: string; holds: boolean },
): Promise<Actor> {
  const { name, sites, account } = opts;
  const { mail } = opts;
  const wallet = testnetWallet({ transport: opts.transport, ...(mail ? (account ? { address: account.address } : {}) : { key: opts.key! }), chainId: opts.chainId ?? polygonAmoy.id, allowedTo: opts.allowedTo, holds: opts.holds });
  // No __SHOP_CHAIN__ override: the Shop settles on whatever the site was built for, and the wallet refuses Polygon, so
  // a site not wired for Amoy fails at its first signature.
  if (mail && opts.chainId === SEPOLIA.chain.id && !opts.emailGuard) throw new Error("the email account needs its Sepolia checks");
  const context = await browser.newContext({ viewport: VIEWPORT, ...(mail || opts.privateWindow && !opts.inWorld ? { serviceWorkers: "block" as const } : {}), ...(account && opts.signedIn ? { storageState: account.storage } : {}), ...(opts.videoDir && !mail && !opts.privateWindow ? { recordVideo: { dir: opts.videoDir, size: VIEWPORT } } : {}) });
  context.setDefaultNavigationTimeout(90_000);
  const cut: string[] = [];
  let losesWallet: Actor["losesWallet"];
  let useWallet: Actor["useWallet"];
  let inTransferTab: Actor["inTransferTab"];
  let review: Page | undefined, active = false;
  if (opts.originalPageOnly && !opts.singlePage && !mail && name === "A" && opts.holds &&
      ["UC-20l", "UC-20o", "UC-20s"].includes(opts.transferCase ?? "")) {
    inTransferTab = async use => {
      if (active || !checkedRelay(wallet) || !wallet.holds) throw new Error("The transfer tab needs a verified relay simulation");
      active = true;
      try {
        review ??= await context.newPage();
        return await use(review);
      } finally { active = false; }
    };
  }
  if (mail) {
    if (!opts.emailGuard) await signsByEmail(context, wallet, cut);
  } else {
    let current = wallet;
    if (opts.holds) useWallet = (next) => {
      if (!next.holds) throw new Error("this window only takes a wallet that sends nothing");
      current = next;
    };
    // The game can read connected accounts. Only the shell can connect, sign or send.
    await context.exposeBinding("__e2eWallet", (source, req: { method: string; params?: unknown[] }) => {
      const url = URL.parse(source.frame.url());
      const origin = url?.origin ?? "a page with no address";
      const site = new URL(sites).origin;
      if (opts.inWorld && !opts.singlePage && !opts.originalPageOnly && req.method === "eth_accounts" &&
          source.page === page && origin === site && url?.pathname === "/play/app.html" &&
          source.frame.parentFrame() === page.mainFrame() && URL.parse(page.mainFrame().url())?.origin === site) {
        return answer(current, req);
      }
      const second = active && review && source.page === review && current === wallet && wallet.holds && checkedRelay(wallet);
      if ((opts.singlePage || opts.originalPageOnly || opts.inWorld) &&
          ((source.page !== page && !second) || source.frame !== source.page.mainFrame() || origin !== site)) {
        cut.push("Only the original Shop page may ask the wallet");
        return { error: { code: 4100, message: "Unexpected wallet source" } };
      }
      if (observers.has(source.page)) {
        if (origin === site && source.frame === source.page.mainFrame() &&
            [...READS, "eth_accounts", "eth_chainId", "net_version"].includes(req.method)) return answer(current, req);
        return { error: { code: 4100, message: "Read-only tab" } };
      }
      if (origin !== site) return answer(current, req, origin);
      return answer(current, req, source.frame === source.page.mainFrame() ? undefined : `a frame of ${origin}`);
    });
    const provider = await context.addInitScript(PAGE_PROVIDER);
    losesWallet = () => provider.dispose();
  }
  // With nothing signed there is nothing to send: this is the second lock, for a page that would try.
  if (opts.holds) {
    await context.route((url) => SENDS.test(url.pathname), guarded((route) => {
      if (route.request().method() !== "POST") return route.fallback();
      cut.push(mail || opts.privateWindow ? "email-send-blocked" : new URL(route.request().url()).pathname);
      return route.abort();
    }));
  }
  if (opts.initScript) await context.addInitScript(opts.initScript);
  const diagnostics = opts.emailGuard?.diagnostics;
  if (opts.emailGuard) await context.routeWebSocket("**/*", socket => {
    cut.push("email-socket-refused");
    diagnostics?.aborted.push("socket");
    return socket.close();
  });
  const page = await context.newPage();
  const finishEmail = opts.emailGuard ? await protectEmail(context, page, sites, wallet, cut, opts.emailGuard) : undefined;
  const checkLogin = () => {
    if (new URL(page.url()).origin !== sites || new URL(page.url()).pathname !== "/auth/login" || cut.length) throw new Error("email-login-origin");
  };
  listenToBell(page);
  // Its trace would hold the code, and what keeps it signed in.
  if (mail || opts.privateWindow) untraced.add(page);
  const filmedFrom = Date.now();
  wallet.onChainChanged = (id) => void page.evaluate((hex) => (window as never as { __e2eWalletEmit: (e: string, v: string) => void }).__e2eWalletEmit("chainChanged", hex), `0x${id.toString(16)}`).catch(() => {});
  page.on("pageerror", (e) => console.log(mail || opts.privateWindow ? "email-page-error" : `  [${name}] page error: ${maskAddresses(e.message)}`));
  const relay: RelayAnswer[] = [];
  const relayed: Promise<Relayed>[] = [];
  const answers = new Map<PageRequest, { index: number; tell: (r: Relayed) => void }>();
  // The intercepted reply and the page event describe the same request. A failed page may already have resolved it as unknown.
  const receiveRelay = (request: PageRequest, status: number, body: unknown) => {
    const pending = answers.get(request);
    if (!pending) return;
    answers.delete(request);
    const answer = result(status, body);
    relay.push(answer);
    relayed[pending.index] = Promise.resolve(outcome(answer));
    pending.tell(outcome(answer));
    recordReply(wallet, answer);
  };
  const relayReply = (request: PageRequest) => {
    if (!answers.has(request)) relayed.push(new Promise(tell => answers.set(request, { index: relayed.length, tell })));
    return (status: number, body: unknown) => receiveRelay(request, status, body);
  };
  // Each with the credits of the step that it was asked in: its answer can come once another one has begun.
  const credits = new Map<PageRequest, TestnetWallet["credits"]>();
  page.on("request", (request) => {
    // A stand-in for the site tells the wallet itself of the ones that it makes up.
    if (!wallet.holds && request.method() === "POST") {
      const { origin, pathname } = new URL(request.url());
      if (origin === new URL(sites).origin && GIVES_CREDIT.test(pathname) && request.frame() === page.mainFrame()) credits.set(request, wallet.credits);
    }
    // What a stand-in gets reaches no relay.
    if (opts.singlePage || wallet.standIn || request.method() !== "POST" || !new URL(request.url()).pathname.endsWith("/transactions")) return;
    relayReply(request);
  });
  // The relay may have got one that failed on its way back.
  page.on("requestfailed", (request) => answers.get(request)?.tell(null));
  page.on("response", (response) => {
    const request = response.request();
    if (response.status() < 300) credits.get(request)?.push(response.json().then((body) => issued(request.postDataJSON(), body)).catch(() => null));
    if (!answers.has(request)) return;
    const add = (body: unknown) => {
      try { receiveRelay(request, response.status(), body); }
      catch { cut.push("Could not save the relay transaction hash"); }
    };
    response.json().then(add, () => add(null));
  });
  return { name, wallet, context, page, relay, relayed, relayReply, cut, inTransferTab, finishEmail, checkLogin, loginStatus: () => diagnostics && (diagnostics.loginStatus ?? 0), filmedFrom, useWallet, ...(mail ? { mail } : {}), ...(losesWallet ? { losesWallet } : {}) };
}

/** A new page asks the wallet for its accounts again. Keep it locked across visits until the participant returns. */
export async function leaveAccount(tab: Actor, current: Actor) {
  await lockWallet({ page: tab.page, wallet: current.wallet });
  await tab.page.getByRole("button", { name: "Sign in" }).or(tab.page.getByRole("link", { name: "Sign in" })).first().waitFor({ timeout: 60_000 });
}
export async function enterAccount(tab: Actor, next: Actor, sites: string, tools: StepTools, automatic = false) {
  if (!tab.useWallet) throw new Error("this window cannot switch sign-ins");
  tab.useWallet(next.wallet);
  delete next.wallet.locked;
  await signIn({ ...tab, wallet: next.wallet }, sites, 5000, tools, true,
    automatic ? how => tools.note(next.name + " " + how) : undefined);
}

/** The person moves their wallet to another network, and the wallet tells the page. */
export const switchNetwork = (a: Actor, chainId: number): Promise<unknown> => a.wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId: `0x${chainId.toString(16)}` }] });
/** The person switches their wallet to another account, or back, and the wallet tells the page. `signsIn`: the site may ask
 * the other account to sign in by itself, once. */
export async function switchAccount(a: Actor, to?: Hex, { signsIn = true } = {}): Promise<void> {
  if (to) a.wallet.switchedTo = to;
  else delete a.wallet.switchedTo;
  // Before the page is told, which may ask right then.
  if (to && signsIn) a.wallet.signsIn = true;
  else delete a.wallet.signsIn;
  await namesNow(a, [to ?? a.wallet.address]);
}
/** The wallet locks, and tells the page that it names no account. */
export async function lockWallet(a: Pick<Actor, "wallet" | "page">): Promise<void> {
  a.wallet.locked = true;
  await namesNow(a, []);
}
const namesNow = (a: Pick<Actor, "page">, to: string[]): Promise<void> =>
  a.page.evaluate((accounts) => (window as never as { __e2eWalletEmit: (e: string, v: string[]) => void }).__e2eWalletEmit("accountsChanged", accounts), to);

export class EmailFirstPage extends Error {
  constructor() { super("email-first-page-refused"); }
}

export async function openShop(a: Actor, sites: string, email: boolean) {
  if (!email) return void await a.page.goto(`${sites}/shop`);
  const first = sites + "/shop/overview";
  try {
    const response = await a.page.goto(first);
    if (!response?.ok() || a.page.url() !== first || a.cut.length) throw new EmailFirstPage();
  } catch {
    throw new EmailFirstPage();
  }
}

/** Signs in the way a MetaMask user does, on the real login page, and ends on the Shop with the account's avatar in the top
 * bar. `see`: pictures each screen on the way. */
export async function signIn(a: Actor, sites: string, idleMs = 30_000, see: Pick<StepTools, "shot" | "screen"> = { shot: async () => {}, screen: async () => {} }, returning = false, onReturn?: (how: string) => void): Promise<void> {
  // networkidle: the dev server's first visit compiles modules, and a click before hydration does nothing. A deployed
  // site may never go idle, so the wait is bounded and going on without it is no failure.
  // An already connected wallet may be asked as the Shop reopens, before there is a Sign in button.
  // The wallet consumes this once. Only an unused return can go on to the explicit login.
  if (onReturn) a.wallet.signsIn = true;
  try {
    await openShop(a, sites, !!a.finishEmail);
    await a.page.waitForLoadState("networkidle", { timeout: idleMs }).catch(() => {});
    if (returning) {
      const restored = await a.page.getByRole("button", { name: /^Account: / }).first().isVisible();
      const automatic = !!onReturn && !a.wallet.signsIn;
      if (onReturn) delete a.wallet.signsIn;
      if (automatic || restored) {
        if (automatic) await afterLogin(a, see, true);
        const accounts = await a.wallet.request({ method: "eth_accounts" }) as string[];
        if (accounts.length !== 1 || accounts[0]?.toLowerCase() !== a.wallet.address.toLowerCase()) throw new Error("the returning wallet is not connected");
        onReturn?.(automatic ? "signed in automatically while the Shop reopened" : "returned with the saved session");
        if (!onReturn || automatic) await see.shot(automatic ? "the Shop signed the returning wallet in" : "the Shop restored the signed-in session");
        return;
      }
    }
  } finally {
    if (onReturn) delete a.wallet.signsIn;
  }
  await see.shot("the Shop, before signing in");
  await a.page.getByRole("button", { name: "Sign in" }).or(a.page.getByRole("link", { name: "Sign in" })).first().click();
  onReturn?.("used the Sign in button");
  await passLogin(a, see, idleMs);
}

/** Goes through the login page that a press has just opened, and ends signed in on the page of the Shop it returns to. */
export async function passLogin(a: Actor, see: Pick<StepTools, "shot" | "screen">, idleMs = 5_000): Promise<void> {
  // The Shop's sign-in leaves for the login page, whose injected-wallet option is MetaMask's (PAGE_PROVIDER
  // reports isMetaMask). It is a first option when the browser has a wallet, or under "More options".
  await a.page.waitForURL(/\/auth\/login/, { timeout: 60_000 });
  await a.page.getByTestId("login-page").waitFor({ timeout: 60_000 });
  await a.page.waitForLoadState("networkidle", { timeout: idleMs }).catch(() => {});
  const metamask = a.page.locator('[data-testid="primary-metamask-button"], [data-testid="more-metamask-button"]');
  if (!a.mail) {
    const offered = await metamask.first().isVisible();
    await see.shot(offered ? "the sign-in page, with the wallet to choose" : "the sign-in page");
    if (!offered) {
      await a.page.getByTestId("show-more-button").click();
      await metamask.first().waitFor({ timeout: 10_000 });
      await see.shot("the wallets to choose from");
    }
  }
  a.wallet.signsIn = true;
  try {
    await (a.mail ? givesCode(a.page, { ...a.mail, checkLogin: a.checkLogin, loginStatus: a.loginStatus }, see) : metamask.first().click());
    await afterLogin(a, see);
  } finally {
    delete a.wallet.signsIn;
  }
}

async function afterLogin(a: Actor, see: Pick<StepTools, "shot" | "screen">, automatic = false) {
  // Back on the Shop, or on the first sign-in's profile page. The profile is optional and asks to accept terms, so it is
  // left alone: the session is already signed in.
  const back = (url: URL) => url.pathname.startsWith("/shop") || url.pathname.startsWith("/auth/quick-setup");
  // An account with no profile is asked for one, once the page has looked for it.
  const profile = a.page.getByRole("heading", { name: "Create your profile" });
  const arrived = async () => new URL(a.page.url()).pathname.startsWith("/shop") || (await profile.isVisible());
  for (const until = Date.now() + 60_000; Date.now() < until && !(await arrived()); await a.page.waitForTimeout(100)) {
    if (!automatic) await see.screen(profile);
  }
  await a.page.waitForURL(back, { timeout: 10_000 });
  if (!new URL(a.page.url()).pathname.startsWith("/shop")) {
    await see.shot("a new account's profile page, skipped");
    const next = new URL(new URL(a.page.url()).searchParams.get("redirectTo") ?? (a.finishEmail ? "/shop/overview" : "/shop"), a.page.url());
    if (next.origin !== new URL(a.page.url()).origin) throw new Error(`the profile page would go on to ${next.origin}`);
    await a.page.goto(next.href);
  }
  // The account's own menu, which only a signed-in top bar has: a session that did not last fails here.
  // A rent dialog can make the signed-in header inert as soon as the visitor returns.
  const account = new URL(a.page.url()).pathname.endsWith("/rent")
    ? a.page.locator('button[aria-label^="Account: "]:visible')
    : a.page.getByRole("button", { name: /^Account: / });
  await account.first().waitFor({ timeout: 60_000 });
}
