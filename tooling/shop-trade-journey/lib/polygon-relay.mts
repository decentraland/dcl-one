import { encodeFunctionData, parseAbi, parseSignature, type Hex } from "viem";
import { forwarding, RELAY_MS } from "./actor.mts";
import { armSimulation } from "./relay-access.mts";
import type { Route } from "playwright-core";
import { AMOY, SEPOLIA } from "./places.mts";
import type { Person } from "./scenarios.mts";

export const scripts = {
  "11r": ["timeout", "high"],
  "11q": ["high"], "13h": ["high"], "15h": ["high"], "15i": ["high"], "15j": ["high"], "16l": ["high"], "17g": ["high"],
  "20v": ["high"], "20w": [], "20x": [], "20y": ["timeout"], "20z": [], "22e": ["high"],
  "11k": ["down"], "11l": [], "11m": ["minimum"], "11n": [],
  "15e": ["down"], "15f": ["down"], "17d": ["high"], "17e": ["high"],
  "18f": ["high"], "18g": ["high"], "18h": ["high"], "18i": ["down"], "18j": ["cap"],
  "20h": ["high"], "20i": ["down"], "20j": ["limited"], "21i": ["down"], "23d": ["high"],
  "16k": ["timeout", "high"], "20s": ["timeout"], "20t": [], "20u": [],
  "11o": ["timeout"], "11p": ["timeout"], "15g": ["server"], "16j": ["empty"], "17f": ["false"], "18l": ["hash"], "18m": ["gateway"],
  "18n": ["local"], "20k": ["reset"], "20l": ["timeout"], "20m": ["timeout", "high"], "20n": ["timeout", "high"],
  "20o": ["timeout", "high"], "20p": ["timeout", "high"], "20q": ["relay_in_flight", "relay_unknown"],
  "21j": ["forwarded"], "20r": ["garbled"],
} as const;
export type Reply = (typeof scripts)[keyof typeof scripts][number];
export const relayScript = (id: string): readonly Reply[] => scripts[id as keyof typeof scripts];
export const relayRoute = (origin: string, url: string, method: string, index: number, count: number) =>
  url === origin + "/transactions-api/v1/transactions" && method === "POST" && index < count;

type Answer = { status: number; body?: string; json?: Record<string, unknown> };
export function relayAnswer(reply: Reply): Answer | null {
  const refused = (status: number, code: string, extra = {}): Answer =>
    ({ status, json: { ok: false, code, error: code, message: code, ...extra } });
  switch (reply) {
    case "timeout": case "reset": case "local": return null;
    case "limited": return refused(429, "rate_limited", { not_sent: true });
    case "down": return refused(503, "unknown", { not_sent: true });
    case "minimum": return refused(400, "sale_price_too_low", { not_sent: true });
    case "cap": return refused(400, "invalid_transaction", { message: "estimated gas 1500001 exceeds the relayer cap 1500000 (raise MAX_GAS_LIMIT if intentional)", not_sent: true });
    case "high": return refused(503, "high_congestion", { not_sent: true });
    case "relay_unknown": case "relay_in_flight": return refused(409, reply);
    case "gateway": return refused(504, "unknown");
    case "hash": return refused(504, "unknown", { txHash: "0x" + "17".repeat(32) });
    case "server": return refused(500, "expectation_failed");
    case "false": return refused(503, "high_congestion", { not_sent: false });
    case "forwarded": return refused(400, "expectation_failed", { error: "invalid_transaction" });
    case "empty": return { status: 200, json: { ok: true } };
    case "garbled": return { status: 200, body: "{" };
  }
}

const splitAbi = parseAbi(["function executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)"]);
const fullAbi = parseAbi(["function executeMetaTransaction(address,bytes,bytes)"]);
export function envelope(from: Hex, call: Hex, signature: Hex, split: boolean) {
  if (!split) return encodeFunctionData({ abi: fullAbi, args: [from, call, signature] });
  const { r, s, yParity } = parseSignature(signature);
  return encodeFunctionData({ abi: splitAbi, args: [from, call, r, s, 27 + yParity!] });
}

type Post = { to: Hex; data: Hex; nonce: bigint; call: Hex };
export function checkPost(body: unknown, from: Hex, expected?: Post) {
  const request = body as { transactionData: { from: string; params: string[] } };
  const tx = request?.transactionData;
  if (!expected || !tx || Object.keys(request).length !== 1 || Object.keys(tx).length !== 2 ||
      tx.from.toLowerCase() !== from.toLowerCase() || !Array.isArray(tx.params) || tx.params.length !== 2 ||
      tx.params[0]!.toLowerCase() !== expected.to.toLowerCase() || tx.params[1]!.toLowerCase() !== expected.data.toLowerCase())
    throw new Error("The relay request differs from the checked wallet signature");
}

// Observe every document, including a button replaced before the next screenshot.
function watchPayments() {
  const seen = (button: Element) => (window as unknown as { __feeVisible(enabled: boolean): Promise<void> }).__feeVisible(!button.hasAttribute("disabled"));
  const payment = /Pay (?:the |this |with |a )?(?:network )?fee\b/i;
  const detect = (node: Node) => {
    if (node.nodeType === 1 && (node as Element).matches("button") && payment.test(node.textContent ?? "")) void seen(node as Element);
    else if (node.nodeType === 1) for (const button of (node as Element).querySelectorAll("button"))
      if (payment.test(button.textContent ?? "")) void seen(button);
  };
  new MutationObserver(records => {
    for (const mutation of records) {
      for (const node of mutation.addedNodes) detect(node);
      const button = mutation.target.parentElement?.closest("button");
      if (button) detect(button);
      if (mutation.target instanceof HTMLButtonElement) detect(mutation.target);
    }
  }).observe(document, { childList: true, subtree: true, characterData: true, attributeFilter: ["disabled"] });
}

export async function forbidPaidIssue(x: Person) {
  await x.context.exposeBinding("__feeVisible", () => { x.cut.push("Issuing copies offered payment"); });
  await x.context.addInitScript(watchPayments);
  await x.page.evaluate(watchPayments);
}

export async function isolateRelay(x: Person, origin: string, id: string, sendLocal?: (body: unknown) => void) {
  const { context, wallet, address, cut } = x;
  const replies = relayScript(id);
  if (!wallet.holds || wallet.chainId() !== SEPOLIA.chain.id || !replies ||
      (!!sendLocal !== (id === "18n")) || (sendLocal && !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)))
    throw new Error("Expected the held wallet on Sepolia and an isolated relay");
  const standIn = replies.length && !sendLocal ? await armSimulation(x, origin) : undefined;
  const signed: Post[] = [];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const state = { before: wallet.wanted?.length ?? 0, signed, posts: 0, finished: 0, payAllowed: false, switchAllowed: false, switches: 0,
    hash: undefined as Hex | undefined, release };
  const refuse = (why: string) => { cut.push(why); throw new Error(why); };
  wallet.beforeSwitch = chain => {
    state.switches++;
    if (!state.switchAllowed || chain !== AMOY.chain.id) refuse("The wallet was asked to switch without choosing to pay");
  };
  wallet.signedMeta = (to, call, signature, nonce, split) => {
    if (signed.length !== state.posts || signed.length >= replies.length || wallet.chainId() !== SEPOLIA.chain.id || cut.length)
      refuse("Another signature was requested before a new confirmation");
    signed.push({ to, call, nonce, data: envelope(address, call, signature, split) });
  };
  await context.exposeBinding("__feeVisible", (_, enabled: boolean) => {
    const checking = ["18h", "20i", "21i", "11n"].includes(id) && !enabled;
    if (!state.payAllowed && !checking) cut.push(id === "22e" ? "Issuing copies offered payment" : "Pay the fee yourself appeared while a previous call could still run");
  });
  await context.addInitScript(watchPayments);
  if (x.page) await x.page.evaluate(watchPayments);
  const handle = async (route: Route) => {
    const req = route.request();
    const index = state.posts++;
    const reply = replies[index];
    if (!reply || !relayRoute(origin, req.url(), req.method(), index, replies.length) || cut.length)
      throw new Error("Unexpected relay request");
    checkPost(req.postDataJSON(), address, signed[index]);
    standIn?.got.push(signed[index]!.data);
    if (reply === "local") {
      // Only the prechecked local acceptance. No redirect, retry or second fetch.
      if (!sendLocal || index !== 0 || req.redirectedFrom() || req.frame() !== x.page.mainFrame() ||
          new URL(req.frame().url()).origin !== origin) throw new Error();
      const bodyToSend = req.postDataJSON();
      sendLocal(bodyToSend);
      const received = forwarding(x);
      const lost = (error: unknown) => {
        received(0, undefined);
        throw error;
      };
      const response = await route.fetch({ postData: JSON.stringify(bodyToSend), maxRedirects: 0, maxRetries: 0, timeout: RELAY_MS }).catch(lost);
      const body = await response.json().catch(lost);
      received(response.status(), body);
      if (!response.ok() || body.ok !== true || body.deduplicated || !/^0x[\da-f]{64}$/i.test(body.txHash)) throw new Error();
      state.hash = body.txHash;
      x.relay.push({ status: response.status(), hash: body.txHash });
    }
    if ((id === "11o" || id === "20l" || id === "20y") && index === 0) await waiting;
    if (id === "20p" && index === 1 && signed[0]?.nonce === 8n && signed[1]?.nonce === 9n) state.payAllowed = true;
    const answer = relayAnswer(reply);
    if (answer?.json?.not_sent === true && !["limited", "cap"].includes(reply) &&
        !["18h", "21i", "20i", "22e"].includes(id) && replies.length === 1) state.payAllowed = true;
    if (answer) await route.fulfill(answer);
    else await route.abort(reply === "timeout" ? "timedout" : "connectionreset").catch(() => {});
    state.finished++;
  };
  await context.route(url => /\/transactions(?:-api|\/|$)/i.test(url.pathname), async route => {
    if (route.request().method() === "GET" && !route.request().url().includes("/transactions-api/")) return route.fallback();
    try { await handle(route); }
    catch {
      cut.push("An unexpected or unmatched relay request was stopped");
      await route.abort().catch(() => {});
    }
  });
  return state;
}
export type RelayState = Awaited<ReturnType<typeof isolateRelay>>;
