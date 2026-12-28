import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, parseAbi, parseAbiParameters, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { landNetwork, landTokenId } from "./contracts";
import { estateRegistryAbi, readEstateAsShown } from "./estate";
import type { ChainReader } from "./read";

const REGISTRY = landNetwork(1).estate;
const FINGERPRINT: Hex = `0x${"ab".repeat(32)}`;
const A = { x: 12, y: -4 };
const B = { x: 13, y: -4 };
const C = { x: 14, y: -4 };
const multicall = parseAbi([
  "struct Call { address target; bytes callData; }",
  "function tryAggregate(bool requireSuccess, Call[] calls) view returns (bytes32)",
]);

/** The registry holding `parcels` in that order, behind Multicall3. Records how many calls it took. */
function chain(parcels: readonly { x: number; y: number }[], { answers = true, fingerprints = [FINGERPRINT] }: { answers?: boolean; fingerprints?: Hex[] } = {}) {
  const sent: string[] = [];
  const reader: ChainReader = {
    chainId: 1,
    async call(to, data) {
      sent.push(to);
      const fingerprint = fingerprints[(sent.length - 1) % fingerprints.length]!;
      const [, calls] = decodeFunctionData({ abi: multicall, data }).args;
      const results = calls.map(({ target, callData }) => {
        expect(target.toLowerCase()).toBe(REGISTRY.toLowerCase());
        const { functionName, args } = decodeFunctionData({ abi: estateRegistryAbi, data: callData });
        expect(args[0]).toBe(7n);
        if (!answers) return { success: false, returnData: "0x" as Hex };
        if (functionName === "getFingerprintV2") return { success: true, returnData: encodeFunctionResult({ abi: estateRegistryAbi, functionName, result: fingerprint }) };
        if (functionName === "getEstateSize") return { success: true, returnData: encodeFunctionResult({ abi: estateRegistryAbi, functionName, result: BigInt(parcels.length) }) };
        const held = parcels[Number(args[1])];
        // Past the end, the registry reverts.
        return held ? { success: true, returnData: encodeFunctionResult({ abi: estateRegistryAbi, functionName, result: BigInt(landTokenId(held.x, held.y)) }) } : { success: false, returnData: "0x" as Hex };
      });
      return encodeAbiParameters(parseAbiParameters("(bool success, bytes returnData)[]"), [results]);
    },
  };
  return { reader, sent };
}

describe("readEstateAsShown", () => {
  it("reads the fingerprint and every parcel at once, and knows its Estate in any order", async () => {
    const { reader, sent } = chain([B, A]);
    expect(await readEstateAsShown(reader, REGISTRY, "7", [A, B])).toEqual({ fingerprint: FINGERPRINT, asShown: true });
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["lost a parcel", [A]],
    ["gained one", [A, B, C]],
    ["had one swapped for another", [A, C]],
  ])("says it isn't the one shown when it %s", async (_how, held) => {
    expect((await readEstateAsShown(chain(held).reader, REGISTRY, "7", [A, B])).asShown).toBe(false);
  });

  it("says so too when the page showed no parcel", async () => {
    expect((await readEstateAsShown(chain([A]).reader, REGISTRY, "7", [])).asShown).toBe(false);
  });

  describe("when it holds more parcels than one call reads", () => {
    const many = Array.from({ length: 3_200 }, (_, index) => ({ x: (index % 100) - 50, y: Math.floor(index / 100) }));

    it("reads them in several, and compares them all", async () => {
      const { reader, sent } = chain([...many].reverse());
      expect((await readEstateAsShown(reader, REGISTRY, "7", many)).asShown).toBe(true);
      expect(sent).toHaveLength(3);
      const swapped = [...many.slice(0, -1), { x: 149, y: 149 }];
      expect((await readEstateAsShown(chain(swapped).reader, REGISTRY, "7", many)).asShown).toBe(false);
    });

    it("fails when it changed between two of them, rather than mix both", async () => {
      const { reader } = chain(many, { fingerprints: [FINGERPRINT, `0x${"cd".repeat(32)}`] });
      await expect(readEstateAsShown(reader, REGISTRY, "7", many)).rejects.toThrow("changed while it was read");
    });
  });

  it("fails when the registry doesn't answer, rather than call it changed", async () => {
    await expect(readEstateAsShown(chain([A], { answers: false }).reader, REGISTRY, "7", [A])).rejects.toThrow("didn't answer");
  });
});
