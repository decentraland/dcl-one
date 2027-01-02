// A testnet wallet for the trade journey: an EIP-1193 provider whose key stays in this Node process.
// The page gets a thin `window.ethereum` that forwards each request over a Playwright binding; signing
// and sending happen here, with viem, and every other call goes to the chain's public RPC.
//
// It refuses any chain but Amoy and Sepolia, typed data whose domain (chainId or salt) names another
// chain or none, transactions for a chain other than the current one, and transactions to a contract
// outside `allowedTo`.
import { BaseError, encodeAbiParameters, hashTypedData, keccak256, createPublicClient, createWalletClient, hexToString, http, RpcRequestError, zeroAddress, type Chain, type Hex, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygonAmoy, sepolia } from "viem/chains";
import { getTransactionError } from "viem/utils";
import { asSigned, askedToSend, askedToSign, type Asked, type TypedData } from "./asked.mts";
import { verifiedRelay } from "./relay-access.mts";
import { feesFor } from "./fees.mts";
import type { Issued } from "./credits.mts";

/** Record the signed bytes' own hash before the node can lose the response. */
export async function dispatch(raw: Hex, record: (hash: Hex) => () => void, send: () => Promise<Hex>): Promise<Hex> {
  const hash = keccak256(raw);
  const refused = record(hash);
  try {
    const reply = await send();
    if (reply?.toLowerCase() !== hash) throw new Error("The node did not confirm the signed transaction's hash");
    return hash;
  } catch (error) {
    // A timeout, an old nonce or "already known" can all follow acceptance.
    if (error instanceof BaseError && error.walk(e => e instanceof RpcRequestError && e.code === -32000 &&
        /^insufficient funds for gas \* price \+ value(:|$)/.test(e.details))) refused();
    throw error;
  }
}

export const TESTNETS: Record<number, Chain> = { [polygonAmoy.id]: polygonAmoy, [sepolia.id]: sepolia };

export const DEFAULT_RPC: Record<number, string> = {
  [polygonAmoy.id]: "https://rpc.decentraland.org/amoy",
  [sepolia.id]: "https://rpc.decentraland.org/sepolia",
};

/** A request the wallet will not carry out, with its EIP-1193 code: 4902 for a chain it does not know,
 * 4100 for a page it does not answer, 4200 for a method it does not support, 4001 (rejected) for everything else. */
export class WalletRefusal extends Error {
  code: 4001 | 4100 | 4200 | 4902;
  constructor(message: string, code: 4001 | 4100 | 4200 | 4902 = 4001) {
    super(message);
    this.code = code;
  }
}

type Request = { method: string; params?: unknown[] };
/** What the chain's node answers for the wallet: these only read. */
export const READS = [
  "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_feeHistory", "eth_gasPrice", "eth_getBalance", "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getBlockReceipts",
  "eth_getCode", "eth_getLogs", "eth_getStorageAt", "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_maxPriorityFeePerGas", "eth_syncing", "web3_clientVersion",
];
/** What asks the person for nothing that a step has to expect. Any other method is a request for a signature or a
 * transaction, or may be one: it is written down, and the wallet refuses those it doesn't know. */
const QUIET = [
  ...READS, "eth_accounts", "eth_requestAccounts", "eth_chainId", "net_version", "wallet_switchEthereumChain", "wallet_addEthereumChain", "wallet_watchAsset", "wallet_requestPermissions", "wallet_getPermissions",
];
/** One of those requests, written down the moment it comes, so that no step can miss it. `declined`: the wallet said no for a
 * reason of its own, and not because the person did. Without a `why`, it is one that `holds`. */
export type Wanted = { intervals?: { start: number; end: number }[]; asked: Asked; declined?: true; why?: string; answered: Promise<void> };
/** A listing or an offer that a wallet signed: all it takes to cancel it, whatever the Shop kept of it. */
export type SignedTrade = { usageKey?: Hex; what: string; contract: Hex; signature: Hex; message: Record<string, unknown> };

/** The first line of the message a sign-in signs. It binds nothing on a chain, and only a sign-in may ask for it. */
const LOGIN = "Decentraland Login";
/** The most gas that one transaction may ask for. The dearest of the Shop's, the rent of a LAND, uses about 1,085,000. */
const MOST_GAS = 2_000_000n;
export const cappedGas = (gas: bigint): bigint => {
  if (gas > MOST_GAS) throw new WalletRefusal(`refused: a transaction that may take ${gas} gas, over the most that one of the Shop's needs`);
  return gas;
};

export type TestnetWallet = {
  observedReceipts?: { hash: string; at: number }[];
  observeTransfer?: (hash: string, at: number, receipt: unknown) => void;
  address: Hex;
  chainId: () => number;
  /** `stranger`: where the request comes from, when that isn't the Shop's page. It is refused, and written down like any other.
   * `sign`: signs what it asks for, once the wallet agrees, for an account whose key isn't here. */
  request: (req: Request, stranger?: string, sign?: () => Promise<Hex>) => Promise<unknown>;
  /** Sends a transaction of the harness's own, which no page asked for: no step has to expect it, and nothing is pictured. */
  sendOwn: (tx: { to: string; data: Hex }, chainId?: number) => Promise<Hex>;
  reserveGas?: (chain: number, gas: bigint, price: bigint, cleanup: boolean) => void;
  /** Hashes of the transactions this wallet broadcast, in order. */
  sent: Hex[];
  /** Save a known hash immediately. Undo only a definitive refusal before broadcast. */
  onDispatched?: (hash: Hex, via: "wallet" | "relay" | "unconfirmed") => () => void;
  /** Attempts at the sender, including any that get no hash back. */
  submissions: number;
  trackPublicListing?: boolean;
  beforePayment?: () => Promise<void>;
  beforeOffer?: () => Promise<void>;
  beforeReplacement?: () => Promise<void>;
  dropNextReply?: boolean;
  /** Submissions without a traceable hash. Locally signed sends retain their hash in sent. */
  lost: number;
  /** Told what the wallet is asked, before it answers: where a person's wallet opens its window. */
  onAsked?: (what: string) => Promise<void>;
  /** What it was asked to sign or send, in order, whatever it answered. */
  wanted: Wanted[];
  /** What it signed or sent that binds: nothing, for one that `holds`. */
  bound: Asked[];
  /** The listings and offers among those, which stay open until something closes them. */
  signed: SignedTrade[];
  /** The discounts that a creator signed, which stay on the same way. */
  discounts: SignedTrade[];
  /** The rental listings it signed. `index`: the count that the Rentals contract keeps of the LAND, which ends them as it grows. */
  rentals: { what: string; contract: Hex; tokenId: string; index: string; signature?: Hex; message?: Record<string, unknown> }[];
  /** The credits that the site gave its page in this step, each once its answer is read, or null for one that can't be. */
  credits: Promise<Issued | null>[];
  /** Whether it declines whatever binds: see `testnetWallet`. */
  holds: boolean;
  /** The person says no to whatever it is asked, or to what this one says: set by a step about that. */
  refuses?: boolean | ((asked: Asked) => boolean);
  /** Called with each request that it would agree to and that binds, or that a stand-in for the relay gets, and with a login
   * that no sign-in is waiting for. It throws at one that the step doesn't expect. */
  allows?: ((asked: Asked) => void) | undefined;
  /** The person is signing in, so one login message is no surprise. */
  signsIn?: boolean;
  /** The account the person switched it to, which it only names: it never signs for it. */
  switchedTo?: Hex;
  /** It is locked, and nobody unlocks it: it names no account, and signs and sends nothing. */
  locked?: boolean;
  /** The relay is a stand-in, so a call signed for it reaches nobody: a wallet that `holds` signs those. The signatures,
   * and the data of the calls that the stand-in got: a signature in none of them went somewhere else. */
  localPurchase?: { containsSignature(params: unknown[]): boolean; beforeSign(raw: TypedData): Promise<void>; signed(signature: Hex): void };
  standIn?: { signed: Hex[]; got: string[] };
  /** What a call on a chain reads through it instead of what the chain holds, or null: staged, for one that `holds`. */
  reads: ((chainId: number, to: string, data: Hex) => Hex | null)[];
  /** Called after wallet_switchEthereumChain, so the page can be told. */
  onChainChanged?: (chainId: number) => void;
  beforeSwitch?: (chainId: number) => void;
  beforeDirect?: (to: Hex | undefined, data: Hex | undefined) => void;
  signedMeta?: (contract: Hex, call: Hex, signature: Hex, nonce: bigint, split: boolean) => void;
};

function testnet(chainId: number): Chain {
  const chain = TESTNETS[chainId];
  if (!chain) throw new WalletRefusal(`refused: chain ${chainId} is not a testnet this journey may use (Amoy 80002, Sepolia 11155111)`, 4902);
  return chain;
}

/**
 * The chain a typed-data domain binds its signature to. Decentraland's own domains (trades, meta
 * transactions) carry it in `salt` as a uint256 rather than in `chainId`; a domain with neither is valid
 * on every chain, so it is refused too.
 */
export function domainChain(domain: { chainId?: unknown; salt?: unknown }): number {
  // viem hashes chainId only when it is a number or bigint and drops any other type from the domain, so a
  // string would pass the check below yet sign a domain that names no chain.
  if (domain.chainId != null && typeof domain.chainId !== "number" && typeof domain.chainId !== "bigint") {
    throw new WalletRefusal(`refused: the domain's chainId is a ${typeof domain.chainId}, not a number`);
  }
  if (domain.salt != null && (typeof domain.salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(domain.salt))) {
    throw new WalletRefusal("refused: the domain's salt is not a 32-byte hex string");
  }
  const ids = [domain.chainId != null ? Number(domain.chainId) : null, domain.salt != null ? Number(BigInt(domain.salt)) : null].filter((x): x is number => x != null);
  if (!ids.length) throw new WalletRefusal("refused: typed data whose domain names no chain (neither chainId nor salt) is valid on mainnet too");
  for (const id of ids) testnet(id);
  if (new Set(ids).size > 1) throw new WalletRefusal(`refused: the domain's chainId and salt disagree (${ids.join(" vs ")})`);
  return ids[0]!;
}

export function testnetWallet(opts: {
  /** Without one, it is an account whose key the site keeps: it sends nothing by itself, and each signature comes with its `sign`. */
  key?: Hex;
  /** That account's address, once it is known. Until then it takes the one that signs in. */
  address?: Hex;
  chainId?: number;
  transport?: (chainId: number) => Transport;
  /** The contracts transactions may go to (any case) on the chain it starts on, or on each; unset, any. */
  allowedTo?: string[] | Record<number, string[]>;
  /** It signs in, and declines anything that would send a transaction or leave a listing, an offer or a permission. */
  holds?: boolean;
}): TestnetWallet {
  const account = opts.key ? privateKeyToAccount(opts.key) : null;
  const transport = opts.transport ?? ((id: number) => http(DEFAULT_RPC[id]));
  let current = testnet(opts.chainId ?? polygonAmoy.id).id;
  const allowed = Array.isArray(opts.allowedTo) ? { [current]: opts.allowedTo } : opts.allowedTo;
  const mayGoTo = (to: string, on: number) => !allowed || (allowed[on] ?? []).some((a) => a.toLowerCase() === to.toLowerCase());
  const clients = new Map<number, { pub: ReturnType<typeof createPublicClient>; wallet: ReturnType<typeof createWalletClient> }>();
  const client = (id: number) => {
    let c = clients.get(id);
    if (!c) {
      const chain = testnet(id);
      c = { pub: createPublicClient({ chain, transport: transport(id) }), wallet: createWalletClient({ ...(account ? { account } : {}), chain, transport: transport(id) }) };
      clients.set(id, c);
    }
    return c;
  };
  const own = (from: unknown) => {
    if (wallet.locked) throw new WalletRefusal("refused: to sign or send while it is locked", 4100);
    if (wallet.switchedTo || (typeof from === "string" && from.toLowerCase() !== wallet.address.toLowerCase())) throw new WalletRefusal(`refused: asked to act for ${from}`);
  };

  // Like a person's wallet, it names its account only to a site it was connected to.
  let connected = false;
  const rejected = () => new WalletRefusal("User rejected the request.");
  /** `what` needs the person when the wallet is locked, or on another account that isn't signing in. No step expects it. */
  const undisturbed = async (what: string) => {
    const asked = wallet.locked ? "to be unlocked" : wallet.switchedTo && !wallet.signsIn ? what : null;
    if (!asked) return;
    wallet.wanted.push({ asked: { what: asked }, declined: true, why: `the wallet was asked ${asked}, which this step does not expect`, answered: Promise.resolve() });
    await wallet.onAsked?.(asked);
    throw rejected();
  };
  const connect = async () => {
    await undisturbed("to connect its other account");
    if (!connected) await wallet.onAsked?.("to connect to the site");
    if (!connected && wallet.refuses === true) throw rejected();
    connected = true;
  };
  /** Before a signature or a transaction. `binds`: it could cost gas, or leave something open that takes gas to undo.
   * `judged`: the step has to expect it. */
  const ask = async (one: Wanted, asked: Asked, binds: boolean, judged = binds, checkHeld = false) => {
    one.asked = asked;
    // As it is when the request comes: another step can start before the answer.
    const { allows, credits } = wallet;
    const opened = Date.now();
    await wallet.onAsked?.(asked.what);
    if (wallet.observedReceipts) one.intervals = [{ start: opened, end: Date.now() }];
    if (asked.call?.name === "useCredits") asked.credits = await Promise.all(credits);
    const no = typeof wallet.refuses === "function" ? wallet.refuses(asked) : wallet.refuses === true;
    // A person who says no was still asked for something, which has to be what the step expects.
    if (judged && (checkHeld || no || !binds || !wallet.holds)) {
      try {
        allows?.(asked);
        if (asked.trade && wallet.beforeReplacement && binds && !wallet.holds && !no) {
          await wallet.beforeReplacement();
          if (wallet.allows !== allows) throw new Error("The replacement step has ended");
        }
      } catch (e) {
        one.why = (e as Error).message;
      }
    }
    if (one.why !== undefined || (binds && wallet.holds && !no)) one.declined = true;
    if (one.declined || no) throw rejected();
    if (binds) wallet.bound.push(asked);
  };

  type Tx = { from?: string; to?: Hex; data?: Hex; value?: Hex; gas?: Hex; chainId?: Hex };
  const check = (tx: Tx, on = current) => {
    // Nothing in the Shop is paid in the coin of the chain, and no step is told of it.
    if (tx.value && BigInt(tx.value)) throw new WalletRefusal(`refused: a transaction that gives away ${BigInt(tx.value)} wei of the chain's coin`);
    if (tx.gas) cappedGas(BigInt(tx.gas));
    if (allowed && !(tx.to && mayGoTo(tx.to, on))) throw new WalletRefusal(`refused: a transaction to ${tx.to ?? "no contract"}, which is not one the journey trades with`);
    if (tx.chainId != null && Number(tx.chainId) !== on) {
      testnet(Number(tx.chainId));
      throw new WalletRefusal(`refused: a transaction for chain ${Number(tx.chainId)} while the wallet is on ${on}`);
    }
  };
  const broadcast = async (tx: Tx, on: number, cleanup = false, request?: Wanted): Promise<Hex> => {
    if (!account) throw new WalletRefusal("refused: this account's key isn't here, so it sends nothing by itself");
    const { wallet: w, pub } = client(on);
    const fees = await feesFor(on, pub);
    // A page that names no gas leaves it to the node, which has the same limit.
    const gas = tx.gas ? BigInt(tx.gas) : cappedGas(await pub.estimateGas({ account, to: tx.to, data: tx.data }));
    // Everything that only reads comes first: one that fails there was never sent.
    const ready = await w.prepareTransactionRequest({ account, chain: testnet(on), to: tx.to, data: tx.data, gas, ...fees });
    if (!cleanup && wallet.beforePayment) await wallet.beforePayment();
    wallet.reserveGas?.(on, ready.gas, ready.maxFeePerGas, cleanup);
    const signing = Date.now();
    const serializedTransaction = await w.signTransaction(ready);
    request?.intervals?.push({ start: signing, end: Date.now() });
    wallet.submissions++;
    const hash = await dispatch(serializedTransaction, id => {
      const retract = wallet.onDispatched?.(id, "wallet");
      wallet.sent.push(id);
      return () => {
        const index = wallet.sent.lastIndexOf(id);
        if (index >= 0) wallet.sent.splice(index, 1);
        retract?.();
      };
    }, () => w.sendRawTransaction({ serializedTransaction })).catch((e: unknown) => {
      // With the words for what the node refused, as no funds for the gas.
      throw getTransactionError(e as Error, { ...ready, account } as never);
    });
    if (wallet.dropNextReply) {
      wallet.dropNextReply = false;
      throw new Error("The connection was lost while waiting for the wallet's reply");
    }
    return hash;
  };

  const wallet: TestnetWallet = {
    address: account?.address ?? opts.address ?? zeroAddress,
    chainId: () => current,
    sent: [],
    submissions: 0,
    lost: 0,
    wanted: [],
    bound: [],
    signed: [],
    discounts: [],
    rentals: [],
    credits: [],
    reads: [],
    holds: opts.holds ?? false,
    async sendOwn({ to, data }, chainId = polygonAmoy.id) {
      if (wallet.holds) throw new WalletRefusal("refused: this wallet sends nothing in this run");
      const on = testnet(chainId).id;
      const tx: Tx = { to: to as Hex, data, chainId: `0x${on.toString(16)}` };
      check(tx, on);
      return broadcast(tx, on, true);
    },
    request({ method, params = [] }, stranger, sign) {
      const respond = async (one?: Wanted) => {
        if (stranger) throw new WalletRefusal(`refused: ${stranger} is not the Shop's page`, 4100);
        if (wallet.localPurchase?.containsSignature(params)) throw new WalletRefusal("The signed call cannot leave the page");
        return handle(method, params, one, sign);
      };
      if (QUIET.includes(method)) return respond();
      const unread: Asked = { what: `for ${method}` };
      const one: Wanted = { asked: unread, answered: Promise.resolve() };
      wallet.wanted.push(one);
      const answer = respond(one).catch((e: unknown) => {
        // It never came to asking the person: no step can expect this one.
        if (one.asked === unread) Object.assign(one, { declined: true, why: `the wallet was asked for what it never does: ${(e as Error).message.replace(/^refused: /, "")}` });
        throw e;
      });
      one.answered = answer.then(() => {}, () => {});
      return answer;
    },
  };
  /** `one`: what a signature or a transaction was written down as. */
  async function handle(method: string, params: unknown[], one?: Wanted, sign = (): Promise<Hex> => Promise.reject(new WalletRefusal("refused: this account's key isn't here"))): Promise<unknown> {
    switch (method) {
      case "eth_accounts":
        return connected && !wallet.locked ? [wallet.switchedTo ?? wallet.address] : [];
      case "eth_requestAccounts":
        await connect();
        return [wallet.switchedTo ?? wallet.address];
      case "eth_chainId":
        return `0x${current.toString(16)}`;
      case "net_version":
        return String(current);
      case "wallet_switchEthereumChain": {
        const [{ chainId }] = params as [{ chainId: string }];
        await undisturbed("to change its network");
        wallet.beforeSwitch?.(Number.parseInt(chainId, 16));
        current = testnet(Number.parseInt(chainId, 16)).id;
        wallet.onChainChanged?.(current);
        return null;
      }
      case "wallet_addEthereumChain":
      case "wallet_watchAsset":
        return null;
      case "wallet_requestPermissions":
        await connect();
        return [{ parentCapability: "eth_accounts" }];
      case "wallet_getPermissions":
        return connected ? [{ parentCapability: "eth_accounts" }] : [];
      case "personal_sign": {
        const [message, from] = params as [Hex, string];
        const words = hexToString(message).split("\n")[0]!;
        // The site may ask the account it switched to to sign in. Its key isn't here, so the person says no.
        const login = words === LOGIN;
        const another = login && wallet.switchedTo !== undefined && from.toLowerCase() === wallet.switchedTo.toLowerCase();
        const awaited = login && wallet.signsIn;
        if (awaited && !account && wallet.address === zeroAddress) wallet.address = from as Hex;
        if (!another) own(from);
        if (login) delete wallet.signsIn;
        await ask(one!, { what: `to sign “${words}”` }, !login, !awaited);
        if (another) throw rejected();
        return account ? account.signMessage({ message: { raw: message } }) : sign();
      }
      case "eth_signTypedData_v4": {
        const [from, json] = params as [string, string];
        own(from);
        const raw = JSON.parse(json) as TypedData;
        const data = asSigned(raw);
        const by = { from: wallet.address, chain: domainChain(data.domain) };
        const { EIP712Domain: _domain, ...types } = data.types;
        const toStandIn = data.primaryType === "MetaTransaction" ? wallet.standIn : undefined;
        const asked = askedToSign(data, by);
        // One that sends can still be made to pay for what it signs for a stand-in.
        const local = data.primaryType === "MetaTransaction" && wallet.holds ? wallet.localPurchase : undefined;
        await ask(one!, asked, !local && !(toStandIn && wallet.holds), true);
        if (local) {
          if (!account || toStandIn || params.length !== 2) throw new WalletRefusal("Unexpected purchase signer");
          await local.beforeSign(raw);
        }
        if (!account && by.chain === sepolia.id && asked.trade?.gives[0]?.kind === "MANA") {
          if (!wallet.beforeOffer) throw new WalletRefusal("no offer expected");
          await wallet.beforeOffer();
        }
        // Marketplace V3 counts uses by signer and the digest of the signed terms.
        const usageKey = wallet.trackPublicListing && asked.trade && by.chain === sepolia.id
          ? keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [
            wallet.address, hashTypedData({ domain: data.domain, types, primaryType: data.primaryType, message: data.message } as never),
          ])) : undefined;
        if (toStandIn && !await verifiedRelay(wallet, toStandIn)) throw new WalletRefusal("The local simulation was not verified");
        const signing = Date.now();
        const signature = account ? await account.signTypedData({ domain: data.domain, types, primaryType: data.primaryType, message: data.message } as never) : await sign();
        one?.intervals?.push({ start: signing, end: Date.now() });
        local?.signed(signature);
        if (toStandIn || (!wallet.holds && data.primaryType === "MetaTransaction")) wallet.signedMeta?.(asked.contract as Hex, (data.message.functionSignature ?? data.message.functionData) as Hex,
          signature, BigInt(String(data.message.nonce)), data.message.functionSignature !== undefined);
        toStandIn?.signed.push(signature);
        const stays = asked.trade ? wallet.signed : asked.discount ? wallet.discounts : undefined;
        stays?.push({ ...(usageKey ? { usageKey } : {}), what: asked.what, contract: data.domain.verifyingContract as Hex, signature, message: data.message });
        if (asked.rental) wallet.rentals.push({ signature, message: data.message, what: asked.what, contract: asked.rental.contract as Hex, tokenId: asked.rental.tokenId, index: String((data.message.indexes as unknown[])[2]) });
        return signature;
      }
      case "eth_sendTransaction": {
        const [{ input, ...tx }] = params as [Tx & { input?: Hex }];
        // The data of a call goes by either name: what is judged is what is sent.
        if (input !== undefined && tx.data !== undefined && input.toLowerCase() !== tx.data.toLowerCase()) throw new WalletRefusal("refused: a transaction with two different calls, in data and in input");
        tx.data ??= input;
        wallet.beforeDirect?.(tx.to, tx.data);
        own(tx.from);
        check(tx);
        // The page can switch the wallet to the other chain before the person answers.
        const chain = current;
        const external = !account && chain === sepolia.id;
        await ask(one!, askedToSend(tx, { from: wallet.address, chain }), true, true, external);
        if (external && wallet.allows) return sign();
        return broadcast(tx, chain, false, one);
      }
      default:
        if (!READS.includes(method)) throw new WalletRefusal(`refused: ${method} is not something the Shop should ask for`, 4200);
        if (method === "eth_call" && wallet.holds) {
          const [{ to, data }] = params as [{ to?: string; data?: Hex }];
          const staged = to && data ? wallet.reads.map((reads) => reads(current, to.toLowerCase(), data)).find((r) => r !== null) : undefined;
          if (staged) return staged;
        }
        const result = await client(current).pub.request({ method, params } as never);
        if (wallet.observedReceipts && method === "eth_getTransactionReceipt" && result && typeof params[0] === "string") {
          const at = Date.now();
          wallet.observedReceipts.push({ hash: params[0], at });
          wallet.observeTransfer?.(params[0], at, result);
        }
        return result;
    }
  }
  return wallet;
}

/**
 * The page side: a `window.ethereum` and an EIP-6963 announcement that forward to `__e2eWallet`.
 * Runs before any page script (Playwright addInitScript), so the Shop finds it like a real extension.
 */
export const PAGE_PROVIDER = String.raw`(() => {
  const listeners = new Map();
  const emit = (event, value) => (listeners.get(event) || []).forEach((fn) => { try { fn(value); } catch {} });
  const provider = {
    // The login page (/auth/login) offers an injected wallet only as MetaMask, enabled when window.ethereum says
    // isMetaMask, and then signs in through window.ethereum itself: the path a MetaMask user takes. The wallet's
    // refusals do not depend on this flag.
    isMetaMask: true,
    isE2eWallet: true,
    request: async ({ method, params }) => {
      const answer = await window.__e2eWallet({ method, params: params ?? [] });
      if (answer && answer.error) {
        const error = new Error(answer.error.message);
        error.code = answer.error.code;
        throw error;
      }
      return answer.result;
    },
    on: (event, fn) => { listeners.set(event, [...(listeners.get(event) || []), fn]); return provider; },
    removeListener: (event, fn) => { listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn)); return provider; },
  };
  window.__e2eWalletEmit = emit;
  Object.defineProperty(window, "ethereum", { value: provider, configurable: true });
  const info = { uuid: "6f1f2c1e-0000-4000-8000-00000000e2e0", name: "E2E testnet wallet", icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E", rdns: "org.decentraland.e2e" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
})();`;

/** The binding's answer: a result, or an error the page rethrows with its EIP-1193 code. */
export async function answer(wallet: TestnetWallet, req: Request, stranger?: string, sign?: () => Promise<Hex>): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  try {
    return { result: await wallet.request(req, stranger, sign) };
  } catch (e) {
    const err = e as { code?: number; shortMessage?: string; message?: string };
    return { error: { code: typeof err.code === "number" ? err.code : -32603, message: err.shortMessage ?? err.message ?? String(e) } };
  }
}

/** Reads a 0x-prefixed 32-byte key from an environment variable, without ever printing it. */
export function keyFrom(env: NodeJS.ProcessEnv, name: string): Hex {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set: export it, or put it in the file E2E_ENV_FILE names (see README)`);
  const key = (value.startsWith("0x") ? value : `0x${value}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${name} is not a 32-byte hex private key`);
  return key;
}
