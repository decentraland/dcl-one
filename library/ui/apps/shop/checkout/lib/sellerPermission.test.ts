import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionResult, type Hex } from "viem";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { minedThrough, noteMined, resetHeadsForTests } from "@web-core/shop-rpc";
import { readSellerPermission, type ListedToken, type PermissionReader } from "./sellerPermission";

const at = (n: string) => `0x${n.repeat(40)}`;
const [NFT, SELLER, BOOK, OLD_BOOK, OTHER] = [at("a"), at("b"), at("c"), at("d"), at("e")] as const;
const ZERO = at("0");
const token: ListedToken = { contractAddress: NFT, tokenId: "7", seller: SELLER, operator: BOOK };

type Chain = { owner?: string | Error; all?: boolean | Error; one?: string | Error; block?: bigint };
/** A node whose reads answer `chain`; an Error fails that read. */
function node(chain: Chain | ((id: bigint) => Chain), chainId = 137) {
  const asked: { name: string; args: readonly unknown[]; block: bigint }[] = [];
  const reader = {
    blockNumber: vi.fn(async () => (typeof chain === "function" ? 100n : (chain.block ?? 100n))),
    callAt: vi.fn(async (on: number, _to: string, data: Hex, block: bigint) => {
      expect(on).toBe(chainId);
      const { functionName: name, args } = decodeFunctionData({ abi: ERC721_ABI, data }) as { functionName: string; args: readonly unknown[] };
      asked.push({ name, args, block });
      const c = typeof chain === "function" ? chain(name === "isApprovedForAll" ? -1n : (args[0] as bigint)) : chain;
      const answer = name === "ownerOf" ? (c.owner ?? SELLER) : name === "isApprovedForAll" ? (c.all ?? false) : (c.one ?? ZERO);
      if (answer instanceof Error) throw answer;
      return encodeFunctionResult({ abi: ERC721_ABI, functionName: name, result: answer } as never) as Hex;
    }),
  } satisfies PermissionReader;
  return { reader, asked };
}
const now = { sleep: async () => {} };
const said = (chain: Chain, tokens = [token]) => readSellerPermission(137, tokens, node(chain).reader, now);
const down = new Error("down");

afterEach(() => {
  vi.useRealTimers();
  resetHeadsForTests({ receipts: true });
});

describe("whether a listed token can be sold", () => {
  it.each<[string, Chain, string]>([
    ["the collection's permission", { all: true }, "on"],
    ["that token's permission alone", { one: BOOK }, "on"],
    ["one of them, the other unread", { all: true, one: down }, "on"],
    ["that token's, the collection's unread", { all: down, one: BOOK }, "on"],
    ["neither", {}, "off"],
    ["one for another marketplace", { one: OLD_BOOK }, "off"],
    ["one missing and the other unread", { one: down }, "unread"],
    ["the collection's unread and no token's", { all: down }, "unread"],
    ["both unread", { all: down, one: down }, "unread"],
    ["its seller's, but somebody else holds it", { owner: OTHER, all: true }, "moved"],
    ["its new owner's", { owner: OTHER, one: BOOK }, "moved"],
    ["an owner that isn't read", { owner: down, all: true }, "unread"],
  ])("%s", async (_, chain, answer) => {
    expect(await said(chain)).toBe(answer);
  });

  it("asks for the listing's own marketplace and seller, all of one block, with the whole token ID", async () => {
    const id = (2n ** 256n - 1n).toString();
    const { reader, asked } = node({ all: true });
    await readSellerPermission(137, [{ ...token, tokenId: id }], reader, now);
    expect(asked.map((a) => a.block)).toEqual([100n, 100n, 100n]);
    expect(asked.find((a) => a.name === "ownerOf")!.args).toEqual([BigInt(id)]);
    expect((asked.find((a) => a.name === "isApprovedForAll")!.args as string[]).map((a) => a.toLowerCase())).toEqual([SELLER, BOOK]);
  });

  it("takes a listing's addresses in any case", async () => {
    const shouted = (address: string) => `0x${address.slice(2).toUpperCase()}`;
    expect(await said({ all: true }, [{ ...token, seller: shouted(SELLER), operator: shouted(BOOK) }])).toBe("on");
    expect(await said({ one: BOOK }, [{ ...token, seller: shouted(SELLER), operator: shouted(BOOK) }])).toBe("on");
  });

  it("stops the whole sale for one token of a bundle, and reads the same one once", async () => {
    const { reader, asked } = node((id) => (id === 9n ? { one: ZERO } : id === -1n ? { all: false } : { one: BOOK }));
    const bundle = ["7", "9", "7", "11", "12", "13"].map((tokenId) => ({ ...token, tokenId }));
    expect(await readSellerPermission(137, bundle, reader, now)).toBe("off");
    expect(asked.filter((a) => a.name === "ownerOf")).toHaveLength(5);
  });

  it.each<[string, Partial<ListedToken>]>([
    ["no token ID", { tokenId: "" }],
    ["a token ID that isn't a number", { tokenId: "0x7" }],
    ["no seller", { seller: "" }],
    ["no marketplace", { operator: ZERO }],
  ])("%s is unread, and asks nothing", async (_, over) => {
    const { reader } = node({ all: true });
    expect(await readSellerPermission(137, [{ ...token, ...over }], reader, now)).toBe("unread");
    expect(reader.blockNumber).not.toHaveBeenCalled();
  });

  it("no token, or a reader that can't read as of a block, is unread", async () => {
    expect(await readSellerPermission(137, [], node({ all: true }).reader, now)).toBe("unread");
    expect(await readSellerPermission(137, [token], {}, now)).toBe("unread");
  });

  it("reads again when a node doesn't have the block yet, and gives up after three", async () => {
    const late = node({ all: true });
    late.reader.callAt.mockRejectedValueOnce(down).mockRejectedValueOnce(down).mockRejectedValueOnce(down);
    expect(await readSellerPermission(137, [token], late.reader, now)).toBe("on");
    const never = node({ owner: down });
    expect(await readSellerPermission(137, [token], never.reader, now)).toBe("unread");
    expect(never.reader.blockNumber).toHaveBeenCalledTimes(3);
  });

  it("takes no answer from before a transaction this page saw mined", async () => {
    noteMined(80002, 200n);
    expect(minedThrough(80002)).toBe(200n);
    expect(await readSellerPermission(80002, [token], node({ all: true, block: 199n }, 80002).reader, now)).toBe("unread");
    expect(await readSellerPermission(80002, [token], node({ all: true, block: 200n }, 80002).reader, now)).toBe("on");
  });

  /** A node whose head is each of `blocks` in turn, then the last; the seller turned the permission off at 201. */
  const lagging = (blocks: bigint[], during: (block: bigint) => void = () => {}) => {
    const at = node({ all: true });
    at.reader.blockNumber.mockImplementation(async () => (blocks.length > 1 ? blocks.shift()! : blocks[0]!));
    const answer = at.reader.callAt.getMockImplementation()!;
    at.reader.callAt.mockImplementation(async (...args) => {
      during(args[3]);
      const off = args[3] === 201n && decodeFunctionData({ abi: ERC721_ABI, data: args[2] }).functionName === "isApprovedForAll";
      return off ? (encodeFunctionResult({ abi: ERC721_ABI, functionName: "isApprovedForAll", result: false }) as Hex) : answer(...args);
    });
    return at;
  };

  it("takes no yes from an older block after one it couldn't read whole", async () => {
    let failed = false;
    const { reader } = lagging([201n, 200n], (block) => {
      if (block === 201n && !failed) {
        failed = true;
        throw down;
      }
    });
    expect(await readSellerPermission(137, [token], reader, now)).toBe("unread");
    expect(reader.callAt.mock.calls.every(([, , , block]) => block === 201n)).toBe(true);
  });

  it("nor in a later check, until a node that is up to date answers", async () => {
    expect(await readSellerPermission(137, [token], lagging([201n]).reader, now)).toBe("off");
    expect(await readSellerPermission(137, [token], lagging([200n]).reader, now)).toBe("unread");
    expect(await readSellerPermission(137, [token], lagging([200n, 200n, 200n, 200n, 202n]).reader, now)).toBe("on");
    // Another chain's blocks say nothing of this one's.
    expect(await readSellerPermission(80002, [token], node({ all: true, block: 5n }, 80002).reader, now)).toBe("on");
  });

  it("takes no yes from before a transaction seen mined while it was read", async () => {
    const { reader } = lagging([200n], () => noteMined(137, 201n));
    expect(await readSellerPermission(137, [token], reader, now)).toBe("unread");
  });

  it("ends at its deadline when the node never answers, and lets the reads go", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const reader: PermissionReader = { blockNumber: async () => 100n, callAt: (_c, _t, _d, _b, s) => ((signal = s), new Promise<Hex>(() => {})) };
    const check = readSellerPermission(137, [token], reader);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await check).toBe("unread");
    expect(signal!.aborted).toBe(true);
  });
});
