import { isDeepStrictEqual } from "node:util";
import { encodeAbiParameters, hashTypedData, keccak256, parseAbi, parseEther, toHex, zeroHash, type Hex } from "viem";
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
]);

// The step independently checks the exact token number and current owner.
export function offerTerms(body: Record<string, unknown>, address: Hex, id: string) {
  const signer = address.toLowerCase();
  const contract = id === "UC-43h" ? SEPOLIA_MASKS : id === "UC-27c" ? SEPOLIA_LAND : undefined;
  const typed = body.typedData as { message: { checks: Record<string, string>; received: { value: string }[] } };
  const { checks, received } = typed.message;
  const tokenId = received[0]!.value;
  const { salt, effective, contractSignatureIndex, signerSignatureIndex } = checks;
  if (!contract || ![tokenId, effective, contractSignatureIndex, signerSignatureIndex].every(v => typeof v === "string" && /^(0|[1-9]\d{0,77})$/.test(v)) ||
      typeof salt !== "string" || !/^0x[0-9a-f]{64}$/.test(salt) || salt === zeroHash ||
      Math.abs(Number(effective) - Date.now() / 1000) > 90 || !Number.isSafeInteger(Number(contractSignatureIndex)) ||
      !Number.isSafeInteger(Number(signerSignatureIndex)) || typeof body.token !== "string" || !body.token) throw new Error("email-offer-checks");
  const expiration = maskEnd(1);
  const mana = SEPOLIA.mana.toLowerCase();
  const amount = String(parseEther("1"));
  const message = {
    checks: { uses: "1", expiration: String(expiration), effective, salt, contractSignatureIndex, signerSignatureIndex, allowedRoot: zeroHash, externalChecks: [] },
    sent: [{ assetType: "1", contractAddress: mana, value: amount, extra: "0x" }],
    received: [{ assetType: "3", contractAddress: contract.toLowerCase(), value: tokenId, extra: "0x", beneficiary: signer }],
  };
  const data = { domain, types: TYPES, primaryType: "Trade", message };
  const matches = (actual: unknown, expected: unknown) => {
    const normalize = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) =>
      ["signer", "beneficiary", "from", "verifyingContract", "contractAddress"].includes(k) && typeof x === "string" ? x.toLowerCase() : x));
    if (!isDeepStrictEqual(normalize(actual), normalize(expected))) throw new Error("email-offer-mismatch");
  };
  matches(body, { from: signer, kind: "typedData", chainId, token: body.token, typedData: data });
  const read = { address: SEPOLIA.marketplace, abi } as const;
  return {
    data,
    async current(chain: ChainClient) {
      const [market, owner] = await Promise.all([
        chain.readContract({ ...read, functionName: "contractSignatureIndex" }),
        chain.readContract({ ...read, functionName: "signerSignatureIndex", args: [address] }),
      ]);
      if (String(market) !== contractSignatureIndex || String(owner) !== signerSignatureIndex) throw new Error("email-offer-index");
    },
    publication(value: Record<string, unknown>, signature: Hex) {
      const c = value.checks as Record<string, number>;
      if (![c.effective, c.expiration].every(Number.isSafeInteger) || Math.floor(c.effective! / 1000) !== Number(effective) ||
          Math.floor(c.expiration! / 1000) !== expiration) throw new Error("email-offer-time");
      matches(value, {
        signer, signature, chainId, network: "ETHEREUM", type: "bid",
        checks: { uses: 1, expiration: c.expiration, effective: c.effective, salt, contractSignatureIndex: Number(contractSignatureIndex),
          signerSignatureIndex: Number(signerSignatureIndex), allowedRoot: "0x", externalChecks: [] },
        sent: [{ assetType: 1, contractAddress: mana, amount, extra: "" }],
        received: [{ assetType: 3, contractAddress: contract.toLowerCase(), tokenId, extra: "", beneficiary: signer }],
      });
    },
    async cancelled(chain: ChainClient, signature: Hex) {
      const hashed = keccak256(signature);
      const bySigner = (hash: Hex) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [address, hash]));
      const keys = [hashed, bySigner(hashed), bySigner(hashTypedData(data as never))];
      const result = await Promise.all(keys.map(key => chain.readContract({ ...read, functionName: "cancelledSignatures", args: [key] })));
      if (!result.includes(true)) throw new Error("email-offer-still-open");
    },
  };
}
