// What became of the acceptances of offers for a token on Ethereum that this browser keeps (market/ethereum/records.ts). The
// acceptance's dialog says it when the offer it was opened on can't be told apart from them, and the page of the token's
// offers when none of its rows can: an offer leaves that list once it expires, and nothing else is left of it after a reload.
import { Alert, ShopContractLink } from "@dcl/one-ui";
import { useQuery } from "@tanstack/react-query";

import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { isEthereumChain, type EthereumChainId } from "@shop/market/lib/sendIntent";
import { callAt, headAtLeast, onceBlockIsThere } from "../ethereum/chain";
import { minedFloor, pageRecords, unresolved, type RecordStore, type SendRecord } from "../ethereum/records";
import { resolveRecords } from "../ethereum/resolve";
import { acceptancesOf } from "../ethereum/venue";
import { bounded, READ_TIMEOUT_MS } from "../lib/tx";
import { tokenKey } from "../store/cancelledOffers";
import type { TokenRecord } from "./TokenAction";

/** `out`: one may still go through; `sold`: one did, and the token left the account; `over`: neither, and something was sent. */
export type Earlier = { kind: "out" | "sold" | "over"; txUrl: string | null };

export const EARLIER_TEXT = {
  out: "You accepted an offer for this item, and it may still go through. Check the transaction to see how it ends.",
  sold: "You accepted an offer for this item, and it went through.",
};

/** How often the page looks again at one that may still go through. */
const LOOK_MS = 15_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const mine = (records: readonly SendRecord[], token: TokenRecord) => acceptancesOf(records, token.chainId, token.contractAddress, token.tokenId).filter((r) => r.outcome !== "refused");

const outOf = (chainId: EthereumChainId, sent: readonly SendRecord[]): Earlier | null => {
  const out = sent.find(unresolved);
  return out ? { kind: "out", txUrl: explorerTxUrl(chainId, out.hash) } : null;
};

/** `Earlier` for the token, as the chain says it now; null when this browser keeps no acceptance of it. */
export async function earlierOf(token: TokenRecord, account: string, records: RecordStore = pageRecords): Promise<Earlier | null> {
  const chainId = token.chainId as EthereumChainId;
  const kept = records.show(account);
  if (mine(kept, token).length === 0) return null;
  const all = await resolveRecords(chainId, account, kept, Date.now());
  const sent = mine(all, token);
  const out = outOf(chainId, sent);
  if (out) return out;
  const sold = sent.find((r) => r.outcome === "success");
  // The token may have come back since: only its owner now says that it was sold. Read no earlier than anything the account
  // is known to have done, such as buying it back.
  if (sold && (await ownerSince(chainId, token, minedFloor(all, chainId))) !== account.toLowerCase()) return { kind: "sold", txUrl: explorerTxUrl(chainId, sold.hash) };
  return { kind: "over", txUrl: null };
}

async function ownerSince(chainId: EthereumChainId, token: TokenRecord, floor: bigint): Promise<string> {
  const block = await headAtLeast(chainId, floor, pause);
  if (block === null) throw new Error("no node has the account's newest block yet");
  const owner = await onceBlockIsThere(() => callAt(chainId, block, { address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)] }), pause);
  return String(owner).toLowerCase();
}

/** The same for the page: one the chain can't be asked about may still go through, as far as this browser knows. */
async function shownOf(token: TokenRecord, account: string): Promise<Earlier | null> {
  try {
    return await bounded(earlierOf(token, account), READ_TIMEOUT_MS);
  } catch (error) {
    const out = outOf(token.chainId as EthereumChainId, mine(pageRecords.show(account), token));
    if (out) return out;
    throw error;
  }
}

/** On the page of the token's offers: an acceptance `account` sent from this browser, with its transaction, for as long as its record is kept. */
export function EarlierAcceptance({ token, account, className }: { token: TokenRecord; account: string; className?: string }) {
  const { data, isError } = useQuery({
    queryKey: ["earlier-acceptance", tokenKey(token), account.toLowerCase()],
    queryFn: () => shownOf(token, account),
    enabled: isEthereumChain(token.chainId),
    staleTime: 0,
    // The page takes the notice away while a dialog is open, and the acceptance may end there: what it said before is no answer.
    gcTime: 0,
    retry: false,
    refetchInterval: ({ state }) => (state.status === "error" || state.data?.kind === "out" ? LOOK_MS : false),
  });
  // A read fails only when none is on its way any more (`shownOf`), so one that still says so is old.
  if (!data || data.kind === "over" || (isError && data.kind === "out")) return null;
  return (
    <div className={className}>
      <Alert
        tone={data.kind === "out" ? "warning" : "info"}
        data-testid="shop-earlier-acceptance"
        action={data.txUrl ? <ShopContractLink name="View transaction" href={data.txUrl} /> : undefined}
      >
        {EARLIER_TEXT[data.kind]}
      </Alert>
    </div>
  );
}
