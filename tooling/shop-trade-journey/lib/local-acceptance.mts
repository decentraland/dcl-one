import { readJson } from "./response.mts";
import { decodeFunctionData, encodeFunctionData, erc20Abi, erc721Abi, isAddress, keccak256, parseAbi, parseEther, toHex, verifyTypedData, zeroHash, type Hex } from "viem";
import { CALLS } from "./asked.mts";
import { disposableWallets, proveFork, singlePurchase } from "./cancelled-gate.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { TYPES } from "./staged.mts";
import type { Nodes } from "./funding.mts";
import type { Site } from "./target.mts";
import type { Context } from "./scenarios.mts";

function need(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}
const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
const digest = /^0x[\da-f]{64}$/i;
const amount = parseEther("1");

export function localEndpoints(env: NodeJS.ProcessEnv) {
  need(env.E2E_ENV_FILE === undefined && env.E2E_LOCAL_SHOP === "1" &&
    /^https:\/\/127\.0\.0\.1(:\d+)?$/.test(env.E2E_REMOTE_ORIGIN ?? ""), "UC-18n needs the isolated HTTPS Shop on 127.0.0.1 without an environment file");
  for (const name of ["AMOY", "SEPOLIA"])
    need(/^https?:\/\/127\.0\.0\.1(:\d+)?(\/[-a-zA-Z0-9_/.]*)?$/.test(env["E2E_RPC_" + name] ?? ""), "UC-18n needs a literal loopback RPC for " + name);
}

export async function acceptanceCall(call: Hex, a: Hex, b: Hex, collection: Hex, hash: string, now: bigint) {
  const decoded = decodeFunctionData({ abi: CALLS, data: call });
  need(decoded.functionName === "accept" && decoded.args[0].length === 1, "Expected one acceptance");
  const trade = decoded.args[0][0]!;
  const { checks, signature, sent, received } = trade;
  const money = sent[0], token = received[0];
  need(same(trade.signer, b) && same(keccak256(signature), hash) && signature.length === 132 &&
    sent.length === 1 && money?.assetType === 1n && same(money.contractAddress, AMOY.mana) &&
    money.value === amount && same(money.beneficiary, a) && money.extra === "0x" &&
    received.length === 1 && token?.assetType === 3n && same(token.contractAddress, collection) &&
    token.value === 1n && same(token.beneficiary, b) && token.extra === "0x" &&
    checks.uses === 1n && checks.effective <= now && now < checks.expiration && checks.allowedRoot === zeroHash &&
    !checks.allowedProof.length && !checks.externalChecks.length &&
    same(call, encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[trade]] })) &&
    await verifyTypedData({ address: b, signature, primaryType: "Trade", types: TYPES, message: trade,
      domain: { name: AMOY.signsAs, version: "1.0.0", verifyingContract: AMOY.marketplace, salt: toHex(AMOY.chain.id, { size: 32 }) } }),
  "Expected B's exact signed 1 MANA offer for A's wearable");
}

export function acceptanceSeed(env: NodeJS.ProcessEnv, nodes: Nodes, site: Site, item: Context["item"], a: Hex, b: Hex, wallets: Hex[]) {
  const { origin, payTo } = site;
  const { chain } = nodes.Amoy;
  const collection = item.contract as Hex;
  const hash = env.E2E_LOCAL_OFFER_HASH, id = env.E2E_LOCAL_OFFER_ID;
  async function check() {
    localEndpoints(env);
    need(origin === env.E2E_REMOTE_ORIGIN && new URL(origin).origin === origin, "The Shop must be the configured loopback origin");
    need(!same(a, b) && disposableWallets(env, [a, b, ...wallets]), "Fresh disposable wallets and the local wallet exclusion list are required");
    need(payTo && same(payTo, env.E2E_LOCAL_RELAY ?? "") && ![a, b].some(x => same(x, payTo)), "The local relay must match the Shop's relay");
    need(item.itemId === "0" && isAddress(collection), "Select the seeded collection's first wearable");
    need(id && /^[\w-]{1,128}$/.test(id) && hash && digest.test(hash), "Supply B's seeded trade ID and offer signature hash");
    await Promise.all([AMOY, SEPOLIA].map(async place => {
      const prefix = "E2E_LOCAL_" + place.name.toUpperCase();
      const pin = env[prefix + "_PIN"], pinHash = env[prefix + "_HASH"];
      const { rpc, chain } = nodes[place.name];
      need(pin && /^\d+$/.test(pin) && Number.isSafeInteger(Number(pin)) && pinHash && digest.test(pinHash), "Missing " + place.name + " fork pin or block hash");
      need(chain.chain.id === place.chain.id && chain.transport.url === rpc && env["E2E_RPC_" + place.name.toUpperCase()] === rpc,
        "Expected the configured local " + place.name + " node");
      await proveFork({ origin, rpc }, { pinBlock: Number(pin), pinHash: pinHash as Hex }, place)
        .catch(() => { throw new Error("The direct and Shop " + place.name + " nodes must agree on the pinned Anvil fork and head"); });
    }));
    const read = async (path: string) => {
      const res = await fetch(origin + "/shop-api/v1/" + path, { redirect: "error", signal: AbortSignal.timeout(8000) });
      return (await readJson(res, "Cannot read the local offer seed")).data;
    };
    const query = "contractAddress=" + collection + "&tokenId=1";
    const [rows, bids] = await Promise.all([read("nfts?" + query), read("bids?" + query + "&status=open&limit=100")]);
    const row = rows?.[0], bid = bids?.results?.[0];
    need(rows?.length === 1 && row?.nft?.owner?.toLowerCase() === a.toLowerCase() && !row.order && row.rental?.status !== "open",
      "A needs free wearable #1 in the Shop");
    need(bids?.results?.length === 1 && bid?.tradeId === id && bid.bidder?.toLowerCase() === b.toLowerCase() &&
      bid.price === String(amount) && bid.tradeContractAddress?.toLowerCase() === AMOY.marketplace.toLowerCase(),
      "B needs the only open V3 offer for 1 MANA on A's wearable #1");
    const market = AMOY.marketplace;
    const [block, owner, approved, balance, allowance, nonce] = await Promise.all([
      chain.getBlock(),
      chain.readContract({ address: collection, abi: erc721Abi, functionName: "ownerOf", args: [1n] }),
      chain.readContract({ address: collection, abi: erc721Abi, functionName: "isApprovedForAll", args: [a, market] }),
      chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "balanceOf", args: [b] }),
      chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "allowance", args: [b, market] }),
      chain.readContract({ address: market, abi: parseAbi(["function getNonce(address) view returns (uint256)"]), functionName: "getNonce", args: [a] }),
    ]);
    need(same(owner, a) && approved, "A must own wearable #1 and allow the V3 marketplace to sell it");
    need(balance >= amount && allowance >= amount, "B needs 1 MANA and permission for the V3 marketplace to spend it");
    return { block, nonce, hash };
  }
  return {
    relay: payTo,
    async pending() {
      try { await check(); return null; }
      catch (e) { return e instanceof Error ? e.message : "The local offer seed could not be verified"; }
    },
    async arm(c: Context) {
      const x = c.a, wallet = x.wallet;
      need(c.gas && c.sites === origin && c.chain === chain && same(c.item.contract, collection) && same(x.address, a) &&
        same(c.b.address, b) && same(wallet.address, a) && wallet.holds && !wallet.standIn && !wallet.localPurchase,
      "The held local seller wallet is required");
      const { block } = await check();
      let gate: ReturnType<typeof singlePurchase> | undefined;
      let claimed = false, privatePart = "";
      wallet.localPurchase = {
        containsSignature: params => !!privatePart && JSON.stringify(params).toLowerCase().includes(privatePart),
        async beforeSign(raw) {
          need(!claimed && !x.cut.length, "Only one acceptance signature is allowed");
          claimed = true;
          const { block, nonce, hash } = await check();
          const call = raw.message.functionData as Hex;
          await acceptanceCall(call, a, b, collection, hash, block.timestamp);
          const once = singlePurchase(a, call, nonce);
          once.claim(raw);
          need(!x.cut.length, "The acceptance was stopped");
          gate = once;
          wallet.localPurchase!.signed = signature => {
            once.signed(signature);
            privatePart = signature.slice(2, 130).toLowerCase();
            wallet.signedMeta!(AMOY.marketplace, call, signature, nonce, false);
          };
        },
        signed() { throw new Error("No acceptance was checked"); },
      };
      return { fromBlock: block.number + 1n, post(body: unknown) {
        need(gate && !x.cut.length, "No acceptance was signed");
        gate.post(body);
      } };
    },
  };
}
