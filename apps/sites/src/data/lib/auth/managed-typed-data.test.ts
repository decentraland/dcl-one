import { encodeFunctionData, erc20Abi, erc721Abi, maxUint256, parseAbi } from "viem";
import { describe, expect, it } from "vitest";

import { deployedOffChainMarketplaces, LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";

import type { RpcCall } from "../creators/chain/collectionFactories";
import { ContractName, getContract } from "../creators/chain/contracts";

import { managedTypedDataCheck } from "./managed-typed-data";

const POLYGON_MANA = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4";
const AMOY_MANA = "0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0";
const ETHEREUM_MANA = "0x0f5d2fb29fb7d3cfee444a200298f468908cc942";
const POLYGON_MARKETPLACE_V3 = "0xe38ef22abe871513555cba89adfe45ab4f548ada";
const ETHEREUM_MARKETPLACE_V3 = "0x0f11d0d1671519683bd48abf3dbe779e300941cd";
const POLYGON_BIDS = "0xb96697fa4a3361ba35b774a42c58daccaad1b8e1";
const POLYGON_LEGACY_MARKETPLACE = "0x480a0f4e360e8964e68858dd231c2922f1df45ef";
const AMOY_BIDS = "0x4b66eab79cc03a96fb6275cfcdf23c0db431606d";
const AMOY_LEGACY_MARKETPLACE = "0x0c8ad1f6aadf89d2eb19f01a100a6143108fe2b0";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const COLLECTION = "0x00000000000000000000000000000000000000ee";
const STRANGER = "0x000000000000000000000000000000000000dead";
const ACCOUNT = "0x0000000000000000000000000000000000000b0b";
const FRIEND = "0x000000000000000000000000000000000000f00d";
const TRUE = `0x${"0".repeat(63)}1`;
const FALSE = `0x${"0".repeat(64)}`;

const salt = (chainId: number) => `0x${chainId.toString(16).padStart(64, "0")}`;

type Address = `0x${string}`;
const approve = (spender: string, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as Address, amount] });
const MANA_PRICE = approve(POLYGON_MARKETPLACE_V3, 25n * 10n ** 18n);
const SAFE_TRANSFER_WITH_DATA = parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)"]);
const BATCH_TRANSFERS = parseAbi([
  "function batchTransferFrom(address from, address to, uint256[] tokenIds)",
  "function safeBatchTransferFrom(address from, address to, uint256[] tokenIds, bytes data)",
]);

const SALTED = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "verifyingContract", type: "address" },
  { name: "salt", type: "bytes32" },
];
const CHAINED = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

/** A meta-transaction for `domain`, signed by ACCOUNT. Its call is a MANA price approved to the marketplace unless given. */
function metaTx(domain: Record<string, unknown>, declared: unknown = SALTED, functionSignature: string = MANA_PRICE) {
  return {
    types: {
      EIP712Domain: declared,
      MetaTransaction: [
        { name: "nonce", type: "uint256" },
        { name: "from", type: "address" },
        { name: "functionSignature", type: "bytes" },
      ],
    },
    domain,
    primaryType: "MetaTransaction",
    message: { nonce: 1, from: ACCOUNT, functionSignature },
  };
}

/** The node's RPC, answering every factory with `answer` (or failing), and recording what it was asked. */
function node(answer: string | Error = TRUE) {
  const asked: { chainId: number; to: string }[] = [];
  const rpc: RpcCall = async (chainId, _method, params) => {
    asked.push({ chainId, to: (params[0] as { to: string }).to.toLowerCase() });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { asked, rpc: () => rpc };
}

const refused = (message: RegExp) => expect.objectContaining({ name: "WalletError", code: 4100, message: expect.stringMatching(message) });

describe("the typed data an email account's in-app wallet signs", () => {
  it("signs the Shop's own contracts on Polygon: MANA's meta-transaction and a bid on the marketplace", async () => {
    const { asked, rpc } = node();
    const check = managedTypedDataCheck(rpc);
    await expect(check(metaTx({ name: "(PoS) Decentraland MANA", version: "1", verifyingContract: POLYGON_MANA, salt: salt(137) }))).resolves.toBeUndefined();
    await expect(
      check(metaTx({ name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: POLYGON_MARKETPLACE_V3, salt: salt(137) })),
    ).resolves.toBeUndefined();
    // Only the Shop's book has the bids contract and the older marketplace.
    await expect(check(metaTx({ name: "Decentraland Bid", version: "2", verifyingContract: POLYGON_BIDS, salt: salt(137) }))).resolves.toBeUndefined();
    await expect(
      check(metaTx({ name: "Decentraland Marketplace", version: "2", verifyingContract: POLYGON_LEGACY_MARKETPLACE, salt: salt(137) })),
    ).resolves.toBeUndefined();
    expect(asked).toEqual([]);
  });

  describe("when it takes a listing down from the first Polygon marketplace", () => {
    const first = { name: "Decentraland Marketplace", version: "1", verifyingContract: "0x02080031b45a3c67d338dd4a2cc309d28756a160", salt: salt(137) };
    const cancelOrder = encodeFunctionData({ abi: parseAbi(["function cancelOrder(address nftAddress, uint256 assetId)"]), args: [COLLECTION, 1n] });

    it("signs that call there, and no other", async () => {
      const { asked, rpc } = node();
      const check = managedTypedDataCheck(rpc);
      await expect(check(metaTx(first, SALTED, cancelOrder))).resolves.toBeUndefined();
      const execute = encodeFunctionData({ abi: parseAbi(["function executeOrder(address nftAddress, uint256 assetId, uint256 price)"]), args: [COLLECTION, 1n, 1n] });
      for (const call of [execute, MANA_PRICE, "0x"]) await expect(check(metaTx(first, SALTED, call))).rejects.toEqual(refused(/only for Decentraland's contracts/));
      expect(asked).toEqual([]);
    });

    it("doesn't sign that call for Ethereum, where the account sends it from its own address", async () => {
      const ethereum = { name: "Decentraland Marketplace", version: "1", verifyingContract: LEGACY_MARKETPLACE[1]!.address, salt: salt(1) };
      await expect(managedTypedDataCheck(node(FALSE).rpc)(metaTx(ethereum, SALTED, cancelOrder))).rejects.toMatchObject({ name: "WalletError", code: 4100 });
    });

    it("refuses that call on any other contract", async () => {
      await expect(managedTypedDataCheck(node(FALSE).rpc)(metaTx({ ...first, verifyingContract: STRANGER }, SALTED, cancelOrder))).rejects.toEqual(refused(/only for Decentraland's contracts/));
    });
  });

  it("takes the chain from chainId as well as from the salt, as a number or a hex or decimal string", async () => {
    const check = managedTypedDataCheck(node().rpc);
    for (const chainId of [137, "0x89", "137"]) {
      await expect(
        check(metaTx({ name: "DecentralandMarketplacePolygon", version: "1.0.0", chainId, verifyingContract: POLYGON_MARKETPLACE_V3 }, CHAINED)),
      ).resolves.toBeUndefined();
    }
  });

  it("signs a creator's calls to the registry's contracts, and the same contracts on Amoy", async () => {
    const check = managedTypedDataCheck(node().rpc);
    const manager = getContract(ContractName.CollectionManager, 137);
    // Their own calls (none moves an asset; an empty one stands for them).
    await expect(
      check(metaTx({ name: manager.name, version: manager.version, verifyingContract: manager.address, salt: salt(137) }, SALTED, "0x")),
    ).resolves.toBeUndefined();
    const committee = getContract(ContractName.Committee, 80002);
    await expect(
      check(metaTx({ name: committee.name, version: committee.version, verifyingContract: committee.address, salt: salt(80002) }, SALTED, "0x")),
    ).resolves.toBeUndefined();
    // A creator's fee: MANA approved to the collection manager, and to the third-party registry.
    const amoyManager = getContract(ContractName.CollectionManager, 80002).address;
    const amoyMana = { name: "Decentraland MANA(PoS)", version: "1", verifyingContract: AMOY_MANA, salt: salt(80002) };
    await expect(check(metaTx(amoyMana, SALTED, approve(amoyManager, 30n * 10n ** 18n)))).resolves.toBeUndefined();
    const registry = getContract(ContractName.ThirdPartyRegistry, 137).address;
    const polygonMana = { name: "(PoS) Decentraland MANA", version: "1", verifyingContract: POLYGON_MANA, salt: salt(137) };
    await expect(check(metaTx(polygonMana, SALTED, approve(registry, 30n * 10n ** 18n)))).resolves.toBeUndefined();
  });

  describe("when the call would approve one of the older venues (the legacy marketplace, its bids)", () => {
    // The Shop offers them to browser wallets alone, so an email account approves none of them; it may still revoke what
    // it approved there. (The rentals contract has no deployment on Polygon or Amoy.)
    const venues = [
      { chainId: 137, mana: { name: "(PoS) Decentraland MANA", version: "1", verifyingContract: POLYGON_MANA, salt: salt(137) }, spenders: [POLYGON_LEGACY_MARKETPLACE, POLYGON_BIDS] },
      { chainId: 80002, mana: { name: "Decentraland MANA(PoS)", version: "1", verifyingContract: AMOY_MANA, salt: salt(80002) }, spenders: [AMOY_LEGACY_MARKETPLACE, AMOY_BIDS] },
    ];
    const collectionOn = (chainId: number) => ({ name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION, salt: salt(chainId) });

    it("refuses MANA approved to them, an NFT approved to them, and every NFT approved to them", async () => {
      const check = managedTypedDataCheck(node().rpc);
      for (const { chainId, mana, spenders } of venues) {
        for (const spender of spenders) {
          await expect(check(metaTx(mana, SALTED, approve(spender, 1n))), spender).rejects.toEqual(refused(/approves only Decentraland's contracts/));
          const nft = [
            encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [spender as Address, 7n] }),
            encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [spender as Address, true] }),
          ];
          for (const call of nft) await expect(check(metaTx(collectionOn(chainId), SALTED, call)), spender).rejects.toEqual(refused(/approves only Decentraland's contracts/));
        }
      }
    });

    it("signs their revocation: no MANA, a token's approval cleared, every NFT's approval withdrawn", async () => {
      const check = managedTypedDataCheck(node().rpc);
      for (const { chainId, mana, spenders } of venues) {
        for (const spender of spenders) {
          await expect(check(metaTx(mana, SALTED, approve(spender, 0n))), spender).resolves.toBeUndefined();
          const revocations = [
            encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [ZERO_ADDRESS, 7n] }),
            encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [spender as Address, false] }),
          ];
          for (const call of revocations) await expect(check(metaTx(collectionOn(chainId), SALTED, call)), spender).resolves.toBeUndefined();
        }
      }
    });
  });

  describe("when the call would hand the account's MANA to someone", () => {
    const mana = { name: "(PoS) Decentraland MANA", version: "1", verifyingContract: POLYGON_MANA, salt: salt(137) };

    it("signs MANA approved to the contracts that spend it for a purchase, a bid or a credit, up to a billion MANA, or revoked", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const manager = getContract(ContractName.CreditsManager, 137).address;
      const store = getContract(ContractName.CollectionStore, 137).address;
      for (const spender of [POLYGON_MARKETPLACE_V3, store, manager]) {
        await expect(check(metaTx(mana, SALTED, approve(spender, 10n ** 27n)))).resolves.toBeUndefined();
        await expect(check(metaTx(mana, SALTED, approve(spender, 0n)))).resolves.toBeUndefined();
      }
    });

    it("signs a revocation to any address: a zero allowance grants nothing", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const forwarder = getContract(ContractName.Forwarder, 137).address;
      for (const spender of [STRANGER, ACCOUNT, forwarder]) {
        await expect(check(metaTx(mana, SALTED, approve(spender, 0n)))).resolves.toBeUndefined();
      }
    });

    it("refuses MANA approved to anyone else, a Decentraland contract that spends none included", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const forwarder = getContract(ContractName.Forwarder, 137).address;
      const committee = getContract(ContractName.Committee, 137).address;
      for (const spender of [STRANGER, ACCOUNT, POLYGON_MANA, forwarder, committee]) {
        await expect(check(metaTx(mana, SALTED, approve(spender, 1n)))).rejects.toEqual(refused(/approves only Decentraland's contracts/));
      }
    });

    describe("in full, as the Shop's Authorize step asks", () => {
      const amoyMana = { name: "Decentraland MANA(PoS)", version: "1", verifyingContract: AMOY_MANA, salt: salt(80002) };
      // Each network's own contracts that sell for MANA, by address: what is signed is not read off the table that decides it.
      const POLYGON_SELLERS = {
        "the store": "0x214ffc0f0103735728dc66b61a22e4f163e275ae",
        "marketplace V3": POLYGON_MARKETPLACE_V3,
        "marketplace V2": "0xa40b1d129b8906888720686f3a01921ddf37716f",
        "marketplace V1": "0x540fb08edb56aae562864b390542c97f562825ba",
      };
      const AMOY_SELLERS = {
        "the store": "0xe36abc9ec616c83caaa386541380829106149d68",
        "marketplace V3": "0x36fd1434a6c4b8ade80c9847c1d15033ce34488c",
        "marketplace V2": "0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7",
        "marketplace V1": "0x6ab20ae56673ed65f520b7be332aeb61b3ed727d",
      };
      const networks = [
        { network: "Polygon", chainId: 137, domain: mana, sellers: POLYGON_SELLERS, foreign: AMOY_SELLERS, legacy: [POLYGON_LEGACY_MARKETPLACE, POLYGON_BIDS] },
        { network: "Amoy", chainId: 80002, domain: amoyMana, sellers: AMOY_SELLERS, foreign: POLYGON_SELLERS, legacy: [AMOY_LEGACY_MARKETPLACE, AMOY_BIDS] },
      ];
      const inFull = (domain: Record<string, unknown>, spender: string, amount = maxUint256) => managedTypedDataCheck(node().rpc)(metaTx(domain, SALTED, approve(spender, amount)));

      describe.each(networks)("on $network", ({ chainId, domain, sellers, foreign, legacy }) => {
        it.each(Object.entries(sellers))("signs it to %s", async (_name, spender) => {
          await expect(inFull(domain, spender)).resolves.toBeUndefined();
        });

        it.each(Object.entries(sellers))("refuses any other amount above a billion MANA to %s", async (_name, spender) => {
          for (const amount of [10n ** 27n + 1n, maxUint256 - 1n]) await expect(inFull(domain, spender, amount)).rejects.toEqual(refused(/what one purchase or fee needs/));
        });

        it.each([ContractName.CreditsManager, ContractName.CollectionManager, ContractName.ThirdPartyRegistry])("refuses it to %s, which is approved exactly what it takes", async (name) => {
          await expect(inFull(domain, getContract(name, chainId).address)).rejects.toEqual(refused(/what one purchase or fee needs/));
        });

        it("refuses it to anyone else, and to the other network's contracts", async () => {
          const others = [STRANGER, ACCOUNT, domain.verifyingContract, getContract(ContractName.Forwarder, chainId).address, getContract(ContractName.Committee, chainId).address, ...legacy, ...Object.values(foreign)];
          for (const spender of others) await expect(inFull(domain, spender), spender).rejects.toEqual(refused(/approves only Decentraland's contracts/));
        });
      });

      it.each([
        ["Ethereum", 1, ETHEREUM_MANA, ETHEREUM_MARKETPLACE_V3],
        ["Sepolia", 11155111, "0xfa04d2e2ba9aec166c93dfeeba7427b2303befa9", "0x257db44ac97789c16ab277eae87dcde0c246cc9f"],
      ])("refuses it on %s, to Decentraland's marketplace too", async (_network, chainId, token, marketplace) => {
        for (const spender of [marketplace, ...Object.values(POLYGON_SELLERS)]) {
          await expect(inFull({ name: "MANAToken", version: "1", verifyingContract: token, salt: salt(chainId) }, spender)).rejects.toEqual(refused(/only on Polygon/));
        }
      });
    });

    it("refuses any other MANA call, and typed data on MANA that is no meta-transaction", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const calls = [
        encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [STRANGER, 1n] }),
        encodeFunctionData({ abi: erc20Abi, functionName: "transferFrom", args: [ACCOUNT, STRANGER, 1n] }),
        encodeFunctionData({
          abi: parseAbi(["function increaseAllowance(address spender, uint256 addedValue)"]),
          functionName: "increaseAllowance",
          args: [POLYGON_MARKETPLACE_V3, 1n],
        }),
        encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [POLYGON_MARKETPLACE_V3, true] }),
        "0x",
      ];
      for (const call of calls) await expect(check(metaTx(mana, SALTED, call))).rejects.toMatchObject({ name: "WalletError", code: 4100 });
      const permit = { ...metaTx(mana), primaryType: "Permit", message: { owner: ACCOUNT, spender: STRANGER, value: "1" } };
      await expect(check(permit)).rejects.toEqual(refused(/MANA approvals/));
    });

    it("refuses a call it can't read: no call, one that isn't hex, or an approval cut short", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const unreadable = [
        { nonce: 1, from: ACCOUNT },
        { nonce: 1, from: ACCOUNT, functionSignature: "approve" },
        { nonce: 1, from: "me", functionSignature: MANA_PRICE },
      ];
      for (const message of unreadable) {
        await expect(check({ ...metaTx(mana), message })).rejects.toEqual(refused(/calls it can read/));
      }
      await expect(check(metaTx(mana, SALTED, MANA_PRICE.slice(0, 10 + 64)))).rejects.toEqual(refused(/calls it can read/));
    });

    it("reads the call the type declares, not another one the message carries, and refuses a type it doesn't know", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const typed = metaTx(mana);
      const asData = {
        ...typed,
        types: { ...typed.types, MetaTransaction: [...typed.types.MetaTransaction.slice(0, 2), { name: "functionData", type: "bytes" }] },
        message: { ...typed.message, functionSignature: MANA_PRICE, functionData: approve(STRANGER, maxUint256) },
      };
      await expect(check(asData)).rejects.toEqual(refused(/approves only Decentraland's contracts/));
      await expect(check({ ...asData, message: { ...asData.message, functionData: MANA_PRICE } })).resolves.toBeUndefined();
      const reordered = { ...typed, types: { ...typed.types, MetaTransaction: [...typed.types.MetaTransaction].reverse() } };
      const extra = { ...typed, types: { ...typed.types, MetaTransaction: [...typed.types.MetaTransaction, { name: "to", type: "address" }] } };
      for (const unknown of [reordered, extra]) await expect(check(unknown)).rejects.toEqual(refused(/calls it can read/));
    });
  });

  describe("when the call would hand an NFT to someone", () => {
    const collection = { name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION, salt: salt(137) };

    it("signs a listing's approval to the marketplace, a revoked one, and the account's own NFT sent to a friend", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const calls = [
        encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [POLYGON_MARKETPLACE_V3, true] }),
        encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [STRANGER, false] }),
        encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [POLYGON_MARKETPLACE_V3, 7n] }),
        encodeFunctionData({ abi: erc721Abi, functionName: "transferFrom", args: [ACCOUNT, FRIEND, 7n] }),
        encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [ACCOUNT, POLYGON_BIDS, 7n] }),
        encodeFunctionData({ abi: SAFE_TRANSFER_WITH_DATA, functionName: "safeTransferFrom", args: [ACCOUNT, POLYGON_BIDS, 7n, "0x01"] }),
        // A token's approval cleared: it grants nothing, whoever had it.
        encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: ["0x0000000000000000000000000000000000000000", 7n] }),
      ];
      for (const call of calls) await expect(check(metaTx(collection, SALTED, call))).resolves.toBeUndefined();
    });

    it("reads the collection's batch transfers: only the account's own items pass here (the in-app wallet binds them further)", async () => {
      const check = managedTypedDataCheck(node().rpc);
      const own = [
        encodeFunctionData({ abi: BATCH_TRANSFERS, functionName: "batchTransferFrom", args: [ACCOUNT, FRIEND, [7n, 8n]] }),
        encodeFunctionData({ abi: BATCH_TRANSFERS, functionName: "safeBatchTransferFrom", args: [ACCOUNT, FRIEND, [7n], "0x"] }),
      ];
      for (const call of own) await expect(check(metaTx(collection, SALTED, call))).resolves.toBeUndefined();
      const others = [
        encodeFunctionData({ abi: BATCH_TRANSFERS, functionName: "batchTransferFrom", args: [FRIEND, STRANGER, [7n]] }),
        encodeFunctionData({ abi: BATCH_TRANSFERS, functionName: "safeBatchTransferFrom", args: [FRIEND, STRANGER, [7n], "0x"] }),
      ];
      for (const call of others) await expect(check(metaTx(collection, SALTED, call))).rejects.toEqual(refused(/only the account's own items/));
    });

    it("refuses an NFT approved to anyone else, or moved from another address, before asking the chain", async () => {
      const { asked, rpc } = node();
      const check = managedTypedDataCheck(rpc);
      const calls = [
        encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [STRANGER, true] }),
        encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [STRANGER, 7n] }),
        // Token #0 approved to a stranger: a zero here is a token id, not a revocation.
        encodeFunctionData({ abi: erc721Abi, functionName: "approve", args: [STRANGER, 0n] }),
        encodeFunctionData({ abi: erc721Abi, functionName: "transferFrom", args: [FRIEND, STRANGER, 7n] }),
        encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [FRIEND, STRANGER, 7n] }),
        encodeFunctionData({ abi: SAFE_TRANSFER_WITH_DATA, functionName: "safeTransferFrom", args: [FRIEND, STRANGER, 7n, "0x"] }),
      ];
      for (const call of calls) await expect(check(metaTx(collection, SALTED, call))).rejects.toMatchObject({ name: "WalletError", code: 4100 });
      expect(asked).toEqual([]);
    });
  });

  it("signs for a collection once a Decentraland factory says it deployed it, and asks once per collection", async () => {
    const { asked, rpc } = node(TRUE);
    const check = managedTypedDataCheck(rpc);
    const collection = metaTx({ name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION, salt: salt(137) });
    await expect(check(collection)).resolves.toBeUndefined();
    const factories = asked.length;
    expect(factories).toBeGreaterThan(0);
    expect(asked.every(({ chainId }) => chainId === 137)).toBe(true);
    await expect(check(collection)).resolves.toBeUndefined();
    expect(asked).toHaveLength(factories);
  });

  it("refuses a collection no factory deployed", async () => {
    const check = managedTypedDataCheck(node(FALSE).rpc);
    await expect(check(metaTx({ name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION, salt: salt(137) }))).rejects.toEqual(
      refused(/Decentraland's contracts/),
    );
  });

  it("refuses while the factories can't be read, and asks them again on the next try", async () => {
    let answer: string | Error = new Error("The RPC answered 503");
    const asked: number[] = [];
    const rpc: RpcCall = async (chainId) => {
      asked.push(chainId);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const check = managedTypedDataCheck(() => rpc);
    const collection = metaTx({ name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION, salt: salt(137) });
    await expect(check(collection)).rejects.toEqual(refused(/couldn't check/));
    const first = asked.length;
    answer = TRUE;
    await expect(check(collection)).resolves.toBeUndefined();
    expect(asked.length).toBeGreaterThan(first);
  });

  it("refuses Decentraland's own contracts on Ethereum", async () => {
    const check = managedTypedDataCheck(node().rpc);
    await expect(check(metaTx({ name: "MANAToken", version: "1", verifyingContract: ETHEREUM_MANA, salt: salt(1) }))).rejects.toEqual(refused(/Polygon/));
    await expect(
      check(metaTx({ name: "DecentralandMarketplaceEthereum", version: "1.0.0", chainId: 1, verifyingContract: ETHEREUM_MARKETPLACE_V3 }, CHAINED)),
    ).rejects.toEqual(refused(/Polygon/));
    // A Polygon contract's address under Ethereum's chain is still Ethereum.
    await expect(check(metaTx({ name: "(PoS) Decentraland MANA", version: "1", verifyingContract: POLYGON_MANA, salt: salt(1) }))).rejects.toEqual(
      refused(/Polygon/),
    );
  });

  it("refuses any other contract on Polygon without asking the chain", async () => {
    const { asked, rpc } = node();
    const check = managedTypedDataCheck(rpc);
    await expect(check(metaTx({ name: "USD Coin", version: "2", verifyingContract: STRANGER, salt: salt(137) }))).rejects.toEqual(
      refused(/Decentraland's contracts/),
    );
    expect(asked).toEqual([]);
  });

  it("refuses a domain whose hash would not bind the contract and the chain it shows", async () => {
    const check = managedTypedDataCheck(node().rpc);
    const domain = { name: "(PoS) Decentraland MANA", version: "1", verifyingContract: POLYGON_MANA, salt: salt(137) };
    const cases: unknown[] = [
      // No EIP712Domain: some signers then hash an empty domain.
      { ...metaTx(domain), types: { MetaTransaction: [] } },
      // The type leaves the contract or the chain out of the hash.
      metaTx(domain, SALTED.filter(({ name }) => name !== "verifyingContract")),
      metaTx(domain, SALTED.filter(({ name }) => name !== "salt")),
      // A field typed otherwise, or declared twice.
      metaTx(domain, SALTED.map((field) => (field.name === "verifyingContract" ? { ...field, type: "string" } : field))),
      metaTx(domain, [...SALTED, SALTED[0]]),
      // A domain field the type doesn't declare, or one no EIP712Domain has.
      metaTx({ ...domain, chainId: 137 }),
      metaTx({ ...domain, wallet: STRANGER }, [...SALTED, { name: "wallet", type: "address" }]),
      // No contract at all.
      metaTx({ name: "x", version: "1", salt: salt(137) }, SALTED.filter(({ name }) => name !== "verifyingContract")),
      "not typed data",
      null,
    ];
    for (const typed of cases) await expect(check(typed)).rejects.toMatchObject({ name: "WalletError", code: 4100 });
  });

  it("refuses a domain that names no chain, a malformed one, or two that disagree", async () => {
    const check = managedTypedDataCheck(node().rpc);
    const base = { name: "(PoS) Decentraland MANA", version: "1", verifyingContract: POLYGON_MANA };
    const noChain = SALTED.filter(({ name }) => name !== "salt");
    const both = [...CHAINED, { name: "salt", type: "bytes32" }];
    await expect(check(metaTx(base, noChain))).rejects.toEqual(refused(/names its chain/));
    await expect(check(metaTx({ ...base, salt: "0x89" }))).rejects.toEqual(refused(/names its chain/));
    await expect(check(metaTx({ ...base, chainId: -137 }, [...noChain, { name: "chainId", type: "uint256" }]))).rejects.toEqual(refused(/names its chain/));
    await expect(check(metaTx({ ...base, chainId: 1, salt: salt(137) }, both))).rejects.toEqual(refused(/Polygon/));
    await expect(check(metaTx({ ...base, chainId: 137, salt: salt(1) }, both))).rejects.toEqual(refused(/Polygon/));
    await expect(check(metaTx({ ...base, chainId: 137, salt: salt(137) }, both))).resolves.toBeUndefined();
  });
});

describe("a grant of every NFT of a collection", () => {
  const grant = (operator: string) => encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [operator as Address, true] });
  const onContract = (address: string, chainId = 137) => ({ name: "Decentraland Collection", version: "2", verifyingContract: address, salt: salt(chainId) });

  it("is signed only to the chain's current marketplace: an older one is refused before the chain is asked", async () => {
    const { asked, rpc } = node();
    const check = managedTypedDataCheck(rpc);
    const older = deployedOffChainMarketplaces(137).filter((m) => m.address.toLowerCase() !== POLYGON_MARKETPLACE_V3);
    expect(older.length).toBeGreaterThan(0);
    for (const { address } of older) await expect(check(metaTx(onContract(COLLECTION), SALTED, grant(address)))).rejects.toEqual(refused(/approves only Decentraland's contracts/));
    expect(asked).toEqual([]);
    await expect(check(metaTx(onContract(COLLECTION), SALTED, grant(POLYGON_MARKETPLACE_V3)))).resolves.toBeUndefined();
  });

  it("is signed only on a collection a factory deployed, even at the address of another Decentraland contract", async () => {
    const store = getContract(ContractName.CollectionStore, 137).address;
    const manager = getContract(ContractName.CollectionManager, 137).address;
    for (const address of [POLYGON_MARKETPLACE_V3, store, manager]) {
      const { asked, rpc } = node(FALSE);
      await expect(managedTypedDataCheck(rpc)(metaTx(onContract(address), SALTED, grant(POLYGON_MARKETPLACE_V3))), address).rejects.toEqual(
        refused(/Decentraland's contracts/),
      );
      expect(asked.length, address).toBeGreaterThan(0);
    }
    // Under the contract's own domain, which is no collection's, it isn't asked at all.
    const { asked, rpc } = node(TRUE);
    const own = metaTx({ name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: POLYGON_MARKETPLACE_V3, salt: salt(137) }, SALTED, grant(POLYGON_MARKETPLACE_V3));
    await expect(managedTypedDataCheck(rpc)(own)).rejects.toEqual(refused(/Decentraland's contracts/));
    expect(asked).toEqual([]);
  });

  it("is refused while no factory says it deployed the collection, or none can be read", async () => {
    await expect(managedTypedDataCheck(node(FALSE).rpc)(metaTx(onContract(COLLECTION), SALTED, grant(POLYGON_MARKETPLACE_V3)))).rejects.toEqual(
      refused(/Decentraland's contracts/),
    );
    await expect(
      managedTypedDataCheck(node(new Error("The RPC answered 503")).rpc)(metaTx(onContract(COLLECTION), SALTED, grant(POLYGON_MARKETPLACE_V3))),
    ).rejects.toEqual(refused(/couldn't check/));
  });

  it.each<[string, () => string]>([
    ["a grant of every NFT", () => grant(POLYGON_MARKETPLACE_V3)],
    ["a transfer of the account's own item", () => encodeFunctionData({ abi: erc721Abi, functionName: "transferFrom", args: [ACCOUNT as Address, STRANGER as Address, 1n] })],
  ])("is refused, before the chain is asked, as %s under another primary type on a collection's domain", async (_, call) => {
    const { asked, rpc } = node();
    const typed = { ...metaTx(onContract(COLLECTION), SALTED, call()), primaryType: "Foo" };
    await expect(managedTypedDataCheck(rpc)(typed)).rejects.toEqual(refused(/calls it can read/));
    expect(asked).toEqual([]);
    // The same call as a meta-transaction is read and checked as usual.
    await expect(managedTypedDataCheck(rpc)(metaTx(onContract(COLLECTION), SALTED, call()))).resolves.toBeUndefined();
  });

  it("is withdrawn anywhere without a lookup: a revocation grants nothing", async () => {
    const { asked, rpc } = node(FALSE);
    const revoke = encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [STRANGER, false] });
    await expect(managedTypedDataCheck(rpc)(metaTx({ name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: POLYGON_MARKETPLACE_V3, salt: salt(137) }, SALTED, revoke))).resolves.toBeUndefined();
    expect(asked).toEqual([]);
  });
});
