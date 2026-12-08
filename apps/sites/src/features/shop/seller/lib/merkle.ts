
import { concat, encodeAbiParameters, keccak256, type Hex } from "viem";

function compare(a: Hex, b: Hex): number {
  return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;
}

export function standardLeafHash(types: readonly string[], value: readonly unknown[]): Hex {
  return keccak256(keccak256(encodeAbiParameters(types.map((type) => ({ type })), value)));
}

function hashPair(a: Hex, b: Hex): Hex {
  return keccak256(concat([a, b].sort(compare)));
}

export function standardMerkleRoot(values: readonly (readonly unknown[])[], types: readonly string[]): Hex {
  if (values.length === 0) throw new Error("Expected non-zero number of leaves");
  const leaves = values.map((v) => standardLeafHash(types, v)).sort(compare);
  const tree: Hex[] = new Array<Hex>(2 * leaves.length - 1);
  leaves.forEach((leaf, i) => {
    tree[tree.length - 1 - i] = leaf;
  });
  for (let i = tree.length - 1 - leaves.length; i >= 0; i--) tree[i] = hashPair(tree[2 * i + 1]!, tree[2 * i + 2]!);
  return tree[0]!;
}
