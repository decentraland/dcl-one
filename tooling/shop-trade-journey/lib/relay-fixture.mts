import { createHash } from "node:crypto";
import { rpcNodes } from "./funding.mts";
import { simulationAccess } from "./relay-access.mts";
import type { TestnetWallet } from "./wallet.mts";
export const localOrigin = "https://127.0.0.1:8000";
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
export function localWallet(wallet: TestnetWallet, deny = "other", origin = localOrigin) {
  const list = digest(deny.toLowerCase());
  const env = { E2E_REMOTE_ORIGIN: origin, E2E_LOCAL_SHOP: "1", E2E_LOCAL_DENY_WALLETS: list,
    E2E_LOCAL_DENY_WALLETS_SHA256: digest(list), E2E_RPC_AMOY: "http://127.0.0.1:8001", E2E_RPC_SEPOLIA: "http://127.0.0.1:8002" };
  const nodes = rpcNodes(env);
  for (const { chain } of Object.values(nodes))
    Object.assign(chain, { request: async ({ method }: { method: string }) => method === "web3_clientVersion" ? "anvil/test" : chain.chain.id });
  const access = simulationAccess(env, origin, nodes, [wallet.address]);
  access.bind(wallet);
  return { access, nodes };
}
