// A relayed transfer on the deployed Polygon collections, on a fork (POLYGON_FORK_RPC_URL, an anvil started with --fork-url
// on Polygon): the Shop's own transfer, signed by an email account's wallet with its page-wide check and its confirmed
// intent, through each collection's `executeMetaTransaction`, which a stand-in for the relay simulates and sends from
// another account with no more gas than its estimate, as the relay does. It goes to an account and to a contract that takes
// tokens; a contract that can't receive it is refused with nothing signed, and the collection turns it down by itself too.
// Skipped unless POLYGON_FORK_RPC_URL is set: it needs a fork and the network, so a person runs it.
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { managedTypedDataCheck } from "@/data/lib/auth/managed-typed-data";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { collectionV2, ERC721_ABI, manaToken } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { MetaTransactionError, sendMetaTransaction } from "../lib/metaTx";
import { rpc, setShopRpc } from "../lib/rpc";
import { readRecipient } from "./recipient";
import { RecipientRefusesError, transferItem } from "./transfer";

const FORK = process.env.POLYGON_FORK_RPC_URL;
const API = "https://marketplace-api.decentraland.org/v1";
const COLLECTIONS = 12;
const MANA = manaToken(137).address.toLowerCase();
/** Answers `onERC721Received` with its selector, whatever it is asked. */
const TAKES_TOKENS = "0x63150b7a0260e01b60005260206000f3" as Hex;
const OWNER = parseAbi(["function ownerOf(uint256) view returns (address)"]);

describe.skipIf(!FORK)("a relayed transfer on the deployed collections, on a fork", () => {
  const test = createTestClient({ chain: polygon, mode: "anvil", transport: http(FORK, { timeout: 120_000 }) });
  const chain = createPublicClient({ chain: polygon, transport: http(FORK, { timeout: 120_000 }) });
  const key = privateKeyToAccount(generatePrivateKey());
  const account = key.address.toLowerCase();
  const relayer = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Hex;
  const holder = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Hex;
  const somebody = () => privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
  const signed = vi.fn(async (typed: unknown) => key.signTypedData(typed as never));
  const wallet = managedShopProvider(account, signed as never, managedTypedDataCheck(() => (chainId, method, params) => rpc(chainId as 137, method, params)));
  const posted: { gas: bigint }[] = [];
  let tokens: { contract: string; tokenId: bigint }[] = [];

  if (FORK) setShopRpc(137, FORK);
  afterAll(() => setShopRpc(137, null));

  const ownerOf = async (contract: string, tokenId: bigint) => ((await chain.readContract({ address: contract as Hex, abi: OWNER, functionName: "ownerOf", args: [tokenId] })) as string).toLowerCase();
  async function send(from: Hex, to: Hex, data: Hex, gas = 2_000_000n): Promise<Hex | null> {
    await test.impersonateAccount({ address: from });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: `0x${gas.toString(16)}` }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    return (await chain.waitForTransactionReceipt({ hash })).status === "success" ? hash : null;
  }
  /** Simulates the call from its own account, answers a refusal it sent nothing for, and sends it with the gas it estimated. */
  const relay = (async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/transactions")) return realFetch(url, init);
    const { params } = (JSON.parse(String(init!.body)) as { transactionData: { from: string; params: [Hex, Hex] } }).transactionData;
    let gas: bigint;
    try {
      gas = await chain.estimateGas({ account: relayer, to: params[0], data: params[1] });
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, not_sent: true, error: "invalid_transaction", message: `Error simulating transaction: ${(e as Error).message.split("\n")[0]}` }), { status: 400 });
    }
    posted.push({ gas });
    return new Response(JSON.stringify({ ok: true, txHash: await send(relayer, params[0], params[1], gas) }));
  }) as typeof fetch;
  const realFetch = globalThis.fetch;

  const transfer = (contract: string, tokenId: bigint, to: string) =>
    transferItem({
      provider: intentProvider(wallet, confirmIntent({ kind: "transfer", account, chainId: 137, contract, tokenId, to, call: "safeTransferFrom" }), () => true),
      review: freshReview(),
      account,
      contractAddress: contract,
      chainId: 137,
      tokenId: tokenId.toString(),
      to,
    });

  beforeAll(async () => {
    if (!FORK) return;
    globalThis.fetch = relay;
    for (const address of [relayer, account as Hex]) await test.setBalance({ address, value: 10n ** 20n });
    await test.setCode({ address: holder, bytecode: TAKES_TOKENS });
    const seen = new Set<string>();
    for (const skip of [0, 2_000, 20_000, 60_000, 120_000]) {
      const found = (await (await realFetch(`${API}/nfts?first=60&skip=${skip}&network=MATIC&sortBy=newest`)).json()) as { data: { nft: { contractAddress: string; tokenId: string } }[] };
      for (const { nft } of found.data) {
        const contract = nft.contractAddress.toLowerCase();
        if (tokens.length >= COLLECTIONS || seen.has(contract)) continue;
        seen.add(contract);
        const tokenId = BigInt(nft.tokenId);
        const owner = (await ownerOf(contract, tokenId).catch(() => null)) as Hex | null;
        if (!owner || owner === account) continue;
        await test.setBalance({ address: owner, value: 10n ** 19n });
        if (await send(owner, contract as Hex, encodeFunctionData({ abi: ERC721_ABI, functionName: "transferFrom", args: [owner, account as Hex, tokenId] }))) tokens = [...tokens, { contract, tokenId }];
      }
    }
  }, 600_000);
  afterAll(() => void (globalThis.fetch = realFetch));

  it("should reach an account, and a contract that takes tokens, in every collection", { timeout: 600_000 }, async () => {
    expect(tokens).toHaveLength(COLLECTIONS);
    for (const [index, { contract, tokenId }] of tokens.entries()) {
      const to = index % 2 === 0 ? somebody() : holder;
      expect(await readRecipient({ chainId: 137, contractAddress: contract, tokenId: tokenId.toString(), from: account, to })).toEqual({ contract: to === holder, refuses: false, onOtherChain: false });
      const before = await test.snapshot();
      await transfer(contract, tokenId, to);
      expect(await ownerOf(contract, tokenId), contract).toBe(to);
      await test.revert({ id: before });
    }
    const gas = posted.map((p) => p.gas).sort((a, b) => (a < b ? -1 : 1));
    console.info(`${posted.length} relayed transfers, ${gas[0]} to ${gas.at(-1)} gas`);
    expect(signed).toHaveBeenCalledTimes(COLLECTIONS);
  });

  it("should leave the token where it is when the recipient can't receive it, with nothing signed", { timeout: 600_000 }, async () => {
    signed.mockClear();
    for (const { contract, tokenId } of tokens) {
      for (const to of [MANA, contract]) {
        expect(await readRecipient({ chainId: 137, contractAddress: contract, tokenId: tokenId.toString(), from: account, to })).toEqual({ contract: true, refuses: true, onOtherChain: false });
        await expect(transfer(contract, tokenId, to)).rejects.toBeInstanceOf(RecipientRefusesError);
      }
      expect(await ownerOf(contract, tokenId)).toBe(account);
    }
    expect(signed).not.toHaveBeenCalled();
  });

  it("should be turned down by the collection itself when nothing was read first", { timeout: 600_000 }, async () => {
    for (const { contract, tokenId } of tokens) {
      const functionData = encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [account as Hex, MANA as Hex, tokenId] });
      const intent = confirmIntent({ kind: "transfer", account, chainId: 137, contract, tokenId, to: MANA, call: "safeTransferFrom" });
      const refused = sendMetaTransaction({ provider: intentProvider(wallet, intent, () => true), review: freshReview(), contract: collectionV2(137, contract), kind: "collection", functionData });
      await expect(refused).rejects.toBeInstanceOf(MetaTransactionError);
      expect(await ownerOf(contract, tokenId)).toBe(account);
    }
  });
});
