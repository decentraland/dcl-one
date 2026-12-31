import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, encodeFunctionResult, keccak256, parseAbi, toHex, type Hex } from "viem";
import { polygonAmoy } from "viem/chains";
import { guarded } from "./browser.mts";
import type { Variant } from "./case.mts";
import { called, listingAction, madeBy, ON_SALE } from "./creator.mts";
import { CREDIT } from "./credits.mts";
import { refusedRead, requestKind } from "./email-gate.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { maskAddresses } from "./report.mts";
import { PAGE_MS, type Context } from "./scenarios.mts";
import { payButton, priceIn, reviewItem, shopApi } from "./shop.mts";
import { screen, watchDialog } from "./stale-buy.mts";

export const aggregate = parseAbi([
  "struct Call { address target; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function tryAggregate(bool requireSuccess, Call[] calls) view returns (Result[] returnData)",
]);
const abi = parseAbi(["function cancelledSignatures(bytes32) view returns (bool)"]);
export const cancelledCall = (key: Hex) => encodeFunctionData({ abi, functionName: "cancelledSignatures", args: [key] });

// Only the cancellation of this exact signed listing in the Shop's multicall.
export function cancellation(body: unknown, key: Hex) {
  const request = body as { method?: string; params?: { to?: string; data?: Hex }[] } | null;
  const call = request?.params?.[0];
  if (request?.method !== "eth_call" || !call?.data ||
      call.to?.toLowerCase() !== polygonAmoy.contracts.multicall3.address.toLowerCase()) return -1;
  try {
    const { args: [required, calls] } = decodeFunctionData({ abi: aggregate, data: call.data });
    const data = cancelledCall(key);
    const matches = calls.flatMap((part, i) => part.target.toLowerCase() === AMOY.marketplace.toLowerCase() &&
      part.callData.toLowerCase() === data ? [i] : []);
    return !required && matches.length === 1 ? matches[0]! : -1;
  } catch { return -1; }
}

export function ended(data: Hex, at: number) {
  const results = [...decodeFunctionResult({ abi: aggregate, functionName: "tryAggregate", data })];
  if (!results[at]?.success || results[at]!.returnData !== toHex(0, { size: 32 }))
    throw new Error("The node did not confirm an uncancelled listing");
  results[at] = { success: true, returnData: toHex(1, { size: 32 }) };
  return encodeFunctionResult({ abi: aggregate, functionName: "tryAggregate", result: results });
}

const peer = "https://peer.decentraland.zone";
const active = "/content/entities/active";

export function emailRead(url: URL, site: string, method: string, body: unknown) {
  if (url.origin === peer) {
    return method === "POST" && url.href === peer + active && !!body && typeof body === "object" &&
      Object.keys(body).length === 1 && "pointers" in body && Object.hasOwn(body, "pointers") &&
      Array.isArray(body.pointers) && body.pointers.length > 0 && body.pointers.length <= 100 &&
      body.pointers.every(p => typeof p === "string" && p.length > 0 && p.length <= 512);
  }
  if (requestKind(url, site, method, body) === "read") return true;
  if (method !== "POST" || url.href !== site + url.pathname || !body || typeof body !== "object" ||
      "method" in body || "jsonrpc" in body) return false;
  return (url.pathname === "/shop-api/v1/purchase-offers" && "lines" in body && Array.isArray(body.lines)) ||
    (url.pathname === active && "pointers" in body && Array.isArray(body.pointers));
}

const reason = "This item is no longer available, so nothing was bought.";
const walletWords = /\b(wallet|metamask|walletconnect|coinbase|rabby)\b/i;
export function emailResult(screens: string[], staged: number) {
  const prompt = screens.flatMap(view => view.split("\n")).find(line => walletWords.test(line));
  if (prompt) throw new Error("The email account sees “" + maskAddresses(prompt.trim()) + "”");
  if (!screens.at(-1)?.replace(/\s+/g, " ").includes(reason))
    throw new Error("The Shop said “" + maskAddresses(screens.at(-1) ?? "") + "”");
  if (!staged) throw new Error("The Shop did not check the selected listing after Buy");
}

async function current(sites: string, creator: Hex) {
  const row = called(await madeBy(sites, creator), ON_SALE!);
  listingAction(row, 1, false);
  if (!row.available || !row.trade || !/^[\w-]{1,128}$/.test(row.trade)) throw new Waiting("Hat on sale needs a copy for sale");
  const reply = await shopApi<{ data?: { signature?: Hex } }>(sites, "trades/" + row.trade);
  const bytes = reply?.data?.signature;
  if (!bytes || !/^0x[\da-f]{130}$/i.test(bytes)) throw new Waiting("Hat on sale needs a signed listing");
  return { row, key: keccak256(bytes) };
}

// Keep the public route words used by this case. Omit identifiers, including encoded addresses.
const actions = /^(?:v[123]|credit-authorizations|authorize(?:-publication)?|transactions(?:-api)?|batch|sign|send)$/;
function refusal(method: string, url: URL, sites: string) {
  const safe = refusedRead(url, sites, method);
  const parts = url.pathname.split("/").filter(Boolean);
  const path = safe.path.slice(1).split("/").map((label, i) => actions.test(parts[i] ?? "") ? parts[i] : label);
  return maskAddresses("Refused " + safe.method + " " + url.host + "/" + path.join("/"));
}

export async function guardEmailCancellation(c: Context, key: Hex, note: StepTools["note"]) {
  const { a, sites } = c;
  const state = { pressed: false, staged: 0, balances: 0, note };
  const initial = a.wallet.wanted.length;
  const check = () => {
    if (!a.wallet.holds || a.cut.length || a.wallet.wanted.length !== initial || a.relayed.length || a.wallet.sent.length)
      throw new Error("A request for a signature, a Credits hold or a payment was refused");
  };
  check();
  await a.context.routeWebSocket("**/*", socket => { void socket.close(); });
  await a.context.route("**/*", guarded(async route => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const refuse = (why: string) => {
      a.cut.push(why);
      state.note(refusal(method, url, sites));
      return route.abort();
    };
    if (method === "OPTIONS" && url.origin === peer && url.href !== peer + active)
      return refuse("a request outside the permitted peer reads");
    if (method === "OPTIONS") return route.fallback();
    if (/\/(?:credit-authorizations|authorize(?:-publication)?|transactions(?:-api)?|thirdweb-sign|sign(?:-transaction)?|send)(?:\/|$)/i.test(url.pathname))
      return refuse("a Credits authorization, relay or signing request");
    const balance = method === "GET" && url.origin === sites &&
      url.pathname.toLowerCase() === "/shop-api/v1/users/" + a.address.toLowerCase() + "/credits";
    if (!balance && (method === "GET" || method === "HEAD")) return route.fallback();
    let body: unknown;
    if (!balance) {
      try { body = req.postDataJSON(); } catch { return refuse("an unreadable write"); }
      if (!emailRead(url, sites, method, body)) return refuse("a request outside the permitted Shop reads");
    }
    const at = state.pressed && AMOY.rpc.test(url.origin + url.pathname) ? cancellation(body, key) : -1;
    const stage = (balance || at >= 0) && req.frame() === a.page.mainFrame() && new URL(a.page.url()).origin === sites;
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 10_000 });
    if (response.status() >= 300 && response.status() < 400) return refuse("a redirected read");
    if (!stage || !response.ok()) return route.fulfill({ response });
    const json = await response.json();
    if (balance) {
      if (!json.usd || json.usd.balanceCents == null) return refuse("an unreadable Credits balance");
      json.usd = { balanceCents: 100 * CREDIT };
      state.balances++;
    } else {
      if (json.id !== (body as { id: number }).id || json.error) return refuse("a failed listing check");
      json.result = ended(json.result, at);
      state.staged++;
    }
    return route.fulfill({ response, json });
  }));
  return { state, check };
}

export const EMAIL_CANCELLED: Variant = {
  v: "i", title: "the creator takes the item down while an email account is buying it",
  email: true, unfilmed: true, roles: { a: "buys with Credits using an email account" },
  staged: "Only the buyer's window sees the Credits balance and cancellation. The real listing stays open.",
  async pending(sites, run) {
    if (run.gas || ["localhost", "[::1]", "127.0.0.1"].includes(new URL(sites).hostname)) return "the deployed test site without gas";
    return run.third ? null : "the creator of Hat on sale";
  },
  steps(c) {
    let guard!: Awaited<ReturnType<typeof guardEmailCancellation>>, listing!: Awaited<ReturnType<typeof current>>;
    const { a, sites } = c;
    return [{
      name: "Only A's window sees 100 Credits. A reviews Hat on sale at 1 Credit with an email account",
      actor: "A", part: "given", async run(s) {
        if (c.gas || c.worldLocal || !a.mail || !c.creatorAddress || !a.wallet.holds)
          throw new Waiting("The deployed test site, creator and held email account are required");
        listing = await current(sites, c.creatorAddress);
        guard = await guardEmailCancellation(c, listing.key, s.note);
        const price = await reviewItem(a.page, sites, listing.row, "credits", s);
        guard.check();
        if (!guard.state.balances || priceIn(price) !== 1) throw new Error("Expected the staged balance and a price of 1 Credit");
      },
    }, {
      name: "A presses Buy. Only this window is told the creator took the listing down. The real listing stays open",
      actor: "A", part: "when", async run(s) {
        guard.state.note = s.note;
        const { page } = a;
        const history = await page.evaluateHandle(watchDialog);
        try {
          guard.check();
          const credits = page.getByTestId("pay-with-credits");
          const mana = page.getByTestId("pay-with-mana");
          if ((await credits.count() && !await credits.isChecked()) || (await mana.count() && await mana.isChecked()))
            throw new Error("The purchase is no longer for Credits alone");
          guard.state.pressed = true;
          await payButton(page).click({ timeout: PAGE_MS });
          await s.wait("the purchase explanation", async () => {
            guard.check();
            const view = await screen(page);
            return view.warning || walletWords.test(view.words) || view.words.includes(reason) || undefined;
          }, PAGE_MS);
        } finally {
          const seen = await history.evaluate(stop => stop());
          await history.dispose();
          for (const view of seen) s.note(maskAddresses(view));
          emailResult(seen, guard.state.staged);
          guard.check();
        }
      },
    }, {
      name: "A sees “" + reason + "” without a wallet prompt, a Credits authorization or a payment",
      actor: "A", part: "then", async run(s) {
        guard.state.note = s.note;
        const { words, available } = await screen(a.page);
        emailResult([words], guard.state.staged);
        if (available.length || await payButton(a.page).isVisible()) throw new Error("The Shop still offers Buy");
        const now = await current(sites, c.creatorAddress!);
        if (now.key !== listing.key || now.row.trade !== listing.row.trade) throw new Error("The real listing changed");
        guard.check();
        return reason;
      },
    }];
  },
};
