// The page reads Sepolia from a public node of its own, which can be some blocks behind the one that the tests use. What a
// test sets up on chain counts only once the page would see it too.
import { setTimeout as sleep } from "node:timers/promises";
import { createPublicClient, http } from "viem";
import type { Context } from "./scenarios.mts";
import { SEPOLIA } from "./places.mts";
import { localRpc } from "./funding.mts";

const SHOP_SEPOLIA = "https://ethereum-sepolia-rpc.publicnode.com/";
/** The node is several behind one address: one that is behind can answer after one that isn't. */
const IN_A_ROW = 5;
const EVERY_MS = 1_000;
const LIMIT_MS = 2 * 60_000;
type Chain = Context["chain"];
type Options = { node?: Chain; everyMs?: number; limitMs?: number };

/** Waits until the page's node says so as well, several times in a row. It sends nothing. Elsewhere than on the public Sepolia the page
 * and the tests read the same node. */
export async function seenByShop(chain: Chain, what: string, there: (node: Chain) => Promise<boolean>, { node, everyMs = EVERY_MS, limitMs = LIMIT_MS }: Options = {}): Promise<void> {
  const url = chain.transport?.url;
  if (chain.chain.id !== SEPOLIA.chain.id || (!node && (!url || localRpc(url)))) return;
  const shops = node ?? (createPublicClient({ chain: SEPOLIA.chain, transport: http(SHOP_SEPOLIA) }) as Chain);
  const until = Date.now() + limitMs;
  for (let seen = 0; ; await sleep(everyMs)) {
    seen = (await there(shops).catch(() => false)) ? seen + 1 : 0;
    if (seen === IN_A_ROW) return;
    if (Date.now() >= until) throw new Error(`the Shop's own node for Sepolia doesn't show ${what} yet`);
  }
}
