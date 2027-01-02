import { isDeepStrictEqual } from "node:util";
import { encodeAbiParameters, erc721Abi, hashTypedData, keccak256, parseAbi, parseEther, toHex, zeroHash, type Hex } from "viem";
import { SEPOLIA_LAND, SEPOLIA_MASKS } from "./contracts.mts";
import type { ChainClient } from "./funding.mts";
import { SEPOLIA } from "./places.mts";
import { TYPES } from "./staged.mts";
import { maskEnd } from "./stops.mts";

const chainId = SEPOLIA.chain.id;
const domain = { name: SEPOLIA.signsAs, version: "1.0.0", verifyingContract: SEPOLIA.marketplace, salt: toHex(chainId, { size: 32 }) };
const abi = parseAbi([
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function signatureUses(bytes32) view returns (uint256)",
]);

type Side = "bid" | "public_nft_order";
const matches = (actual: unknown, expected: unknown) => {
  const normalize = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) =>
    ["signer", "beneficiary", "from", "verifyingContract", "contractAddress"].includes(k) && typeof x === "string" ? x.toLowerCase() : x));
  if (!isDeepStrictEqual(normalize(actual), normalize(expected))) throw new Error("email-offer-mismatch");
};

// The step independently checks the exact token number and current owner.
export function offerTerms(body: Record<string, unknown>, address: Hex, id: string) {
  const contract = id === "UC-43h" ? SEPOLIA_MASKS : id === "UC-27c" ? SEPOLIA_LAND : undefined;
  if (!contract) throw new Error("email-offer-checks");
  const typed = body.typedData as { message: { received: { value: string }[] } };
  return tradeTerms(body, address, "bid", { contract, tokenId: typed.message.received[0]!.value }, "1", maskEnd(1));
}

/** The sale of exactly this LAND for exactly this MANA, until the end of the day that the page's form starts with. */
export function saleTerms(body: Record<string, unknown>, address: Hex, tokenId: string | undefined, price: string) {
  if (!tokenId) throw new Error("email-offer-checks");
  return tradeTerms(body, address, "public_nft_order", { contract: SEPOLIA_LAND, tokenId }, price, maskEnd(30));
}

/** Everything is rebuilt and compared whole, so that a field nobody expected also fails. */
function tradeTerms(body: Record<string, unknown>, address: Hex, type: Side, asset: { contract: Hex; tokenId: string }, price: string, expiration: number) {
  const signer = address.toLowerCase();
  const sells = type === "public_nft_order";
  const typed = body.typedData as { message: { checks: Record<string, string> } };
  const { salt, effective, contractSignatureIndex, signerSignatureIndex } = typed.message.checks;
  const age = Date.now() / 1000 - Number(effective);
  if (![asset.tokenId, effective, contractSignatureIndex, signerSignatureIndex].every(v => typeof v === "string" && /^(0|[1-9]\d{0,77})$/.test(v)) ||
      typeof salt !== "string" || !/^0x[0-9a-f]{64}$/.test(salt) || salt === zeroHash ||
      Math.abs(age) > 90 || (sells && age < 0) || !Number.isSafeInteger(Number(contractSignatureIndex)) ||
      !Number.isSafeInteger(Number(signerSignatureIndex)) || typeof body.token !== "string" || !body.token) throw new Error("email-offer-checks");
  const mana = SEPOLIA.mana.toLowerCase();
  const contract = asset.contract.toLowerCase();
  const amount = String(parseEther(price));
  const money = { assetType: "1", contractAddress: mana, value: amount, extra: "0x" };
  const token = { assetType: "3", contractAddress: contract, value: asset.tokenId, extra: "0x" };
  const message = {
    checks: { uses: "1", expiration: String(expiration), effective, salt, contractSignatureIndex, signerSignatureIndex, allowedRoot: zeroHash, externalChecks: [] },
    sent: [sells ? token : money],
    received: [{ ...(sells ? money : token), beneficiary: signer }],
  };
  const data = { domain, types: TYPES, primaryType: "Trade", message };
  matches(body, { from: signer, kind: "typedData", chainId, token: body.token, typedData: data });
  const read = { address: SEPOLIA.marketplace, abi } as const;
  const bySigner = (hash: Hex) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [address, hash]));
  const key = bySigner(hashTypedData(data as never));
  return {
    data, price,
    async current(chain: ChainClient) {
      const [market, owner, holder] = await Promise.all([
        chain.readContract({ ...read, functionName: "contractSignatureIndex" }),
        chain.readContract({ ...read, functionName: "signerSignatureIndex", args: [address] }),
        sells ? chain.readContract({ address: asset.contract, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(asset.tokenId)] }) : undefined,
      ]);
      if (String(market) !== contractSignatureIndex || String(owner) !== signerSignatureIndex) throw new Error("email-offer-index");
      if (sells && String(holder).toLowerCase() !== signer) throw new Error("email-sale-owner");
    },
    publication(value: Record<string, unknown>, signature: Hex) {
      const c = value.checks as Record<string, number>;
      if (![c.effective, c.expiration].every(Number.isSafeInteger) || Math.floor(c.effective! / 1000) !== Number(effective) ||
          Math.floor(c.expiration! / 1000) !== expiration) throw new Error("email-offer-time");
      const pays = { assetType: 1, contractAddress: mana, amount, extra: "" };
      const gives = { assetType: 3, contractAddress: contract, tokenId: asset.tokenId, extra: "" };
      matches(value, {
        signer, signature, chainId, network: "ETHEREUM", type,
        checks: { uses: 1, expiration: c.expiration, effective: c.effective, salt, contractSignatureIndex: Number(contractSignatureIndex),
          signerSignatureIndex: Number(signerSignatureIndex), allowedRoot: "0x", externalChecks: [] },
        sent: [sells ? gives : pays],
        received: [{ ...(sells ? pays : gives), beneficiary: signer }],
      });
    },
    async cancelled(chain: ChainClient, signature: Hex) {
      const hashed = keccak256(signature);
      const keys = [hashed, bySigner(hashed), key];
      const result = await Promise.all(keys.map(key => chain.readContract({ ...read, functionName: "cancelledSignatures", args: [key] })));
      if (!result.includes(true)) throw new Error("email-offer-still-open");
    },
    /** What the marketplace says of these exact terms, by their signer and digest. A sale wins over a later cancellation. */
    async ended(chain: ChainClient): Promise<"bought" | "cancelled" | "open"> {
      const [uses, cancelled] = await Promise.all([
        chain.readContract({ ...read, functionName: "signatureUses", args: [key] }),
        chain.readContract({ ...read, functionName: "cancelledSignatures", args: [key] }),
      ]);
      return uses !== 0n ? "bought" : cancelled === true ? "cancelled" : "open";
    },
  };
}
