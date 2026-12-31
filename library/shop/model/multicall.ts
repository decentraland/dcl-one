import { parseAbi } from "viem";

/** Multicall3, at this address on every chain the Shop reads: it answers many reads from one block. */
export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";

export const MULTICALL_ABI = parseAbi([
  "struct Call { address target; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function tryAggregate(bool requireSuccess, Call[] calls) view returns (Result[] returnData)",
  "function getCurrentBlockTimestamp() view returns (uint256 timestamp)",
]);
