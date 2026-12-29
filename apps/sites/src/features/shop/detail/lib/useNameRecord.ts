// Who controls the ENS record of a NAME of the account's: whoever does decides where the NAME points, and buying a used one
// doesn't change it.
import { useQuery, useQueryClient } from "@tanstack/react-query";

import type { ShopEthereumNameRecord } from "@dcl/one-ui";
import { isEthereumChain } from "@shop/market/lib/sendIntent";

const nameRecordKey = (name: { chainId: number; contractAddress: string; tokenId: string }) => ["name-record", name.chainId, name.contractAddress.toLowerCase(), name.tokenId] as const;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `name`: null reads nothing. `took`: the network confirmed it for the account, which a node that is behind may not see yet. */
export function useNameRecord(name: { chainId: number; contractAddress: string; tokenId: string } | null, account: string | null): { record: ShopEthereumNameRecord; checking: boolean; check(): void; took(): void } {
  const qc = useQueryClient();
  const queryKey = [...(name ? nameRecordKey(name) : ["name-record"]), account?.toLowerCase()];
  const read = useQuery({
    queryKey,
    queryFn: async () => {
      const { chainId, contractAddress, tokenId } = name!;
      if (!isEthereumChain(chainId)) throw new Error("This NAME isn't on Ethereum.");
      // Only for a NAME's owner: nobody else loads the reads.
      const [{ headBlock }, { recordIsWith }] = await Promise.all([import("../../market/ethereum/chain"), import("../../market/ethereum/venue")]);
      const own = await recordIsWith(contractAddress, BigInt(tokenId), account!, chainId, await headBlock(chainId), pause);
      if (own === null) throw new Error("The ENS record couldn't be read.");
      return own;
    },
    enabled: name !== null && account !== null,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  // What an earlier page or purchase read says nothing of now.
  return { record: read.isError ? "unread" : read.data === undefined || !read.isFetchedAfterMount ? "reading" : read.data ? "taken" : "open", checking: read.isFetching, check: () => void read.refetch(), took: () => void qc.cancelQueries({ queryKey }).then(() => qc.setQueryData(queryKey, true)) };
}
