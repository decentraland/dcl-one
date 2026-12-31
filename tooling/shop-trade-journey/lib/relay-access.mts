import type { Nodes } from "./funding.mts";
import type { Scenario, Person } from "./scenarios.mts";
import type { TestnetWallet } from "./wallet.mts";
import { relayScript } from "./polygon-relay.mts";

const staged = new Set("01d 01e 01j 02e 11f 14b 15b 17b 20d 20g".split(" "));
export function simulatesRelay(s: Scenario, gas: boolean) {
  const id = s.id.slice(3);
  return staged.has(id) || (id === "22e" && !gas) || (!!s.polygonFirst && id !== "18n" && !!relayScript(id)?.length);
}

type Check = ReturnType<typeof simulationAccess>;
const permitted = new WeakMap<TestnetWallet, Check>();
type StandIn = NonNullable<TestnetWallet["standIn"]>;
const armed = new WeakMap<TestnetWallet, { standIn: StandIn; proof: Check }>();

export function checkedRelay(wallet: TestnetWallet) {
  const active = armed.get(wallet);
  return !!active && active.standIn === wallet.standIn && active.proof === permitted.get(wallet);
}

export async function verifiedRelay(wallet: TestnetWallet, standIn: StandIn) {
  const active = armed.get(wallet);
  return active?.standIn === standIn && checkedRelay(wallet) && active.proof.addresses.includes(wallet.address) &&
    await active.proof.verified() && standIn === wallet.standIn && checkedRelay(wallet);
}
const reason = "Simulating this relay requires the local Shop, both Anvil forks and disposable signing wallets";

export function simulationAccess(env: NodeJS.ProcessEnv, origin: string, nodes: Nodes, addresses: readonly string[]) {
  async function verified() {
    if (env.E2E_LOCAL_SHOP !== "1" || origin !== env.E2E_REMOTE_ORIGIN || !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)) return false;
    const { localLobby } = await import("./cases-world.mts");
    return localLobby(nodes, origin, true, env, addresses);
  }
  return {
    origin, addresses, verified,
    async pending(s: Scenario, gas: boolean) {
      if (gas && s.localOnly && s.sends)
        return await verified() ? null : "Paid local cases require the configured loopback Shop, both Anvil forks and disposable signing wallets";
      if (!simulatesRelay(s, gas)) return null;
      if (s.id === "UC-01j") return "The local Shop has no email sign-in for this relay simulation";
      return await verified() ? null : reason;
    },
    bind(wallet: TestnetWallet) { permitted.set(wallet, this); },
  };
}

export async function armSimulation(x: Person, origin?: string) {
  const proof = permitted.get(x.wallet);
  if (!proof || (origin !== undefined && origin !== proof.origin) || !proof.addresses.includes(x.address) ||
      x.address !== x.wallet.address || x.mail || !await proof.verified() || new URL(x.page.url()).origin !== proof.origin)
    throw new Error(reason);
  const standIn: StandIn = { signed: [], got: [] };
  armed.set(x.wallet, { standIn, proof });
  x.wallet.standIn = standIn;
  return standIn;
}
