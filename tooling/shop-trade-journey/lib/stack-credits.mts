import { encodeAbiParameters, isAddressEqual, keccak256, recoverMessageAddress, zeroHash, type Hex } from "viem";
import { one, same } from "./amoy-intent.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { issued, type Issued } from "./credits.mts";
import { requireTrade } from "./stack-intent.mts";
import { hex, pins, type Read } from "./stack-cache.mts";

/** Where the answers go when a check fails. No run loads this file. */
export const refusedCredits = "refused-credits.json";

/** The code of dcl-one's CreditsManager at the pinned block, and nothing else. What else it needs is worked out from this code. */
export const creditsReads = (): Read[] => [{ method: "eth_getCode", params: [AMOY_CREDITS_MANAGER.toLowerCase(), hex(pins.amoy.block)] }];

export function creditsProblem(rows: [Read, unknown][]) {
  const code = rows.find(([r]) => r.method === "eth_getCode")?.[1];
  if (!/^0x[0-9a-f]{2}/i.test(String(code))) return "CreditsManager has no code";
}

/** What A pays for each item: 1 MANA is 25 cents at the local rate, and the node rounds each line up to whole Credits of 10 cents. */
const centsEach = 30;
/** The node signs 2% over the price (`DEFAULT_ORACLE_BUFFER_BPS`). The contract takes only the price. */
const signedEach = one * 102n / 100n;
/** How long a credit lasts (`DEFAULT_TTL_SECONDS`). */
const lasts = 300;

const creditFields = [{ type: "address" }, { type: "uint256" }, { type: "address" }, { type: "tuple", components: [
  { name: "value", type: "uint256" }, { name: "expiresAt", type: "uint256" }, { name: "salt", type: "bytes32" }] }] as const;

/** The credit's hash in the contract, which names who may use it, the chain and the manager. */
export const creditHash = (account: Hex, { value, expires, salt }: Pick<Issued, "value" | "expires" | "salt">) =>
  keccak256(encodeAbiParameters(creditFields, [account, 80002n, AMOY_CREDITS_MANAGER, { value, expiresAt: expires, salt: salt as Hex }]));

/** The one credit of a run. It takes the node's answer once, only if it is exactly the one that the case needs, and gives it once. */
export function oneCredit({ account, signer, items }: { account: Hex; signer: Hex; items: string[] }) {
  let phase: "empty" | "issued" | "used" | "closed" = "empty", kept: Issued | undefined;
  function move(from: typeof phase) {
    const current = phase;
    phase = "closed";
    requireTrade(current === from);
  }
  return {
    async issue(asked: unknown, answer: unknown) {
      move("empty");
      const count = BigInt(items.length), now = Math.floor(Date.now() / 1000);
      requireTrade(count === 1n || count === 2n);
      const credit = issued(asked, answer);
      const { credit: { id, signature }, oracleRate, lines } = answer as { credit: { id: string; signature: Hex }; oracleRate: string; lines?: unknown };
      const amount = String(signedEach * count);
      requireTrade(/^0x[0-9a-f]{64}$/.test(id) && id !== zeroHash && /^0x[0-9a-f]{130}$/.test(signature));
      requireTrade(credit.expires > BigInt(now) && credit.expires <= BigInt(now + lasts));
      same(credit.items, items);
      same(answer, {
        credit: { id, amount, availableAmount: amount, expiresAt: Number(credit.expires), signature, contract: AMOY_CREDITS_MANAGER },
        maxCreditedValue: amount, usdCents: centsEach * items.length, oracleRate, ...(lines !== undefined && { lines: items.map(item => ({
          usdCents: centsEach, tradeId: null, contractAddress: item.split(":")[0], itemId: item.split(":")[1], name: null })) }),
      });
      requireTrade(isAddressEqual(await recoverMessageAddress({ message: { raw: creditHash(account, credit) }, signature }), signer));
      kept = credit;
      phase = "issued";
    },
    use(): Issued {
      move("issued");
      phase = "used";
      return kept!;
    },
  };
}
