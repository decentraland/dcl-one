import { describe, expect, it } from "vitest";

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
const COLLECTION = "0x00000000000000000000000000000000000000ee";
const STRANGER = "0x000000000000000000000000000000000000dead";
const TRUE = `0x${"0".repeat(63)}1`;
const FALSE = `0x${"0".repeat(64)}`;

const salt = (chainId: number) => `0x${chainId.toString(16).padStart(64, "0")}`;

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

function metaTx(domain: Record<string, unknown>, declared: unknown = SALTED) {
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
    message: { nonce: 1, from: STRANGER, functionSignature: "0x" },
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
    await expect(check(metaTx({ name: manager.name, version: manager.version, verifyingContract: manager.address, salt: salt(137) }))).resolves.toBeUndefined();
    const committee = getContract(ContractName.Committee, 80002);
    await expect(check(metaTx({ name: committee.name, version: committee.version, verifyingContract: committee.address, salt: salt(80002) }))).resolves.toBeUndefined();
    await expect(check(metaTx({ name: "Decentraland MANA(PoS)", version: "1", verifyingContract: AMOY_MANA, salt: salt(80002) }))).resolves.toBeUndefined();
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
