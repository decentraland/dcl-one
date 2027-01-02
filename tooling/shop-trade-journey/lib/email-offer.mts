import { isDeepStrictEqual } from "node:util";
import { encodeAbiParameters, erc721Abi, hashTypedData, keccak256, parseAbi, parseEther, toHex, zeroAddress, zeroHash, type Hex } from "viem";
import { SEPOLIA_LAND, SEPOLIA_MASKS, SEPOLIA_RENTALS } from "./contracts.mts";
import type { ChainClient } from "./funding.mts";
import { SEPOLIA } from "./places.mts";
import { TYPES } from "./staged.mts";
import { maskEnd, rentalEnds } from "./stops.mts";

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
    ["signer", "beneficiary", "from", "verifyingContract", "contractAddress", "target", "rentalContractAddress"].includes(k) && typeof x === "string" ? x.toLowerCase() : x));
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
    data, price, expires: expiration, rent: false,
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

const uint = (name: string) => ({ name, type: "uint256" });
const LISTING = [{ name: "signer", type: "address" }, { name: "contractAddress", type: "address" }, uint("tokenId"), uint("expiration"),
  { name: "indexes", type: "uint256[3]" }, { name: "pricePerDay", type: "uint256[]" }, { name: "maxDays", type: "uint256[]" }, { name: "minDays", type: "uint256[]" }, { name: "target", type: "address" }];
const rentals = parseAbi([
  "function getContractIndex() view returns (uint256)",
  "function getSignerIndex(address) view returns (uint256)",
  "function getAssetIndex(address, uint256, address) view returns (uint256)",
  "function getRental(address, uint256) view returns (address lessor, address tenant, uint256 endDate)",
]);

/** The page sends a rental's signature with a last byte of 27 or 28, also when the signer answered 0 or 1. */
export const sent = (signature: Hex) => signature.replace(/0([01])$/, (_, v) => v === "0" ? "1b" : "1c");

/** The rental of exactly this LAND, to anyone, for one of these `days` at this MANA a day, until the end of the day that the page's form starts with. */
export function rentalTerms(body: Record<string, unknown>, address: Hex, tokenId: string | undefined, price: string, days = ["1", "7"]) {
  const signer = address.toLowerCase();
  const indexes = (body.typedData as { message?: { indexes?: unknown } } | undefined)?.message?.indexes;
  if (!tokenId || !Array.isArray(indexes) || indexes.length !== 3 || !indexes.every(v => typeof v === "string" && /^(0|[1-9]\d{0,77})$/.test(v)) ||
      typeof body.token !== "string" || !body.token) throw new Error("email-offer-checks");
  const expires = rentalEnds(Date.now());
  const perDay = String(parseEther(price));
  const data = {
    domain: { name: "Rentals", version: "1", chainId, verifyingContract: SEPOLIA_RENTALS }, types: { Listing: LISTING }, primaryType: "Listing",
    message: { signer, contractAddress: SEPOLIA_LAND, tokenId, expiration: String(expires), indexes, pricePerDay: days.map(() => perDay), maxDays: days, minDays: days, target: zeroAddress },
  };
  matches(body, { from: signer, kind: "typedData", chainId, token: body.token, typedData: data });
  const read = { address: SEPOLIA_RENTALS, abi: rentals } as const;
  const land = { address: SEPOLIA_LAND, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(tokenId)] } as const;
  const asset = [SEPOLIA_LAND, BigInt(tokenId), address] as const;
  return {
    data, price, expires, rent: true,
    async current(chain: ChainClient) {
      const [holder, ...now] = await Promise.all([
        chain.readContract(land),
        chain.readContract({ ...read, functionName: "getContractIndex" }),
        chain.readContract({ ...read, functionName: "getSignerIndex", args: [address] }),
        chain.readContract({ ...read, functionName: "getAssetIndex", args: asset }),
      ]);
      if (now.join() !== indexes.join()) throw new Error("email-offer-index");
      if (holder.toLowerCase() !== signer) throw new Error("email-sale-owner");
    },
    publication(value: Record<string, unknown>, signature: Hex) {
      matches(value, {
        network: "ETHEREUM", chainId, expiration: expires * 1000, contractAddress: SEPOLIA_LAND, tokenId, nonces: indexes,
        periods: days.map(d => ({ minDays: Number(d), maxDays: Number(d), pricePerDay: perDay })),
        rentalContractAddress: SEPOLIA_RENTALS, signature: sent(signature), target: zeroAddress,
      });
    },
    /** A rent raises the index too, so whether somebody rented it is read first, all at one block. */
    async ended(chain: ChainClient): Promise<"rented" | "cancelled" | "open"> {
      const { number: blockNumber, timestamp } = await chain.getBlock();
      const [holder, [lessor, , end], index] = await Promise.all([
        chain.readContract({ ...land, blockNumber }),
        chain.readContract({ ...read, functionName: "getRental", args: [SEPOLIA_LAND, BigInt(tokenId)], blockNumber }),
        chain.readContract({ ...read, functionName: "getAssetIndex", args: asset, blockNumber }),
      ]);
      if (holder.toLowerCase() === SEPOLIA_RENTALS || (lessor.toLowerCase() === signer && end > timestamp)) return "rented";
      if (holder.toLowerCase() !== signer || index < BigInt(indexes[2])) throw new Error("email-sale-owner");
      return index > BigInt(indexes[2]) ? "cancelled" : "open";
    },
  };
}
