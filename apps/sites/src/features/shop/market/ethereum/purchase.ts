// One email-account purchase on Ethereum, as a store the screens render (`useEthereumPurchase.ts`): what it needs (the
// account's MANA and ETH, the fee of each step), what the review shows, and how its sending goes. The store is kept per
// account and purchase in this page, so a closed and reopened dialog finds the same purchase, and it starts from the
// account's records, so a reload finds what was sent: a sent step is watched to its receipt, never sent again.
import type { Hex } from "viem";

import type { ShopEthereumFunds, ShopEthereumRefusal, ShopEthereumSendState, ShopEthereumSentStep, ShopEthereumStep } from "@dcl/one-ui";
import { confirmIntent, intentProvider, IntentRefusedError, type ConfirmedIntent, type RequestProvider } from "@shop/market/lib/intentProvider";
import {
  approveCallData,
  checkEthereumPurchaseIntent,
  resetCallData,
  sendRequestParams,
  stepsOf,
  venueCallData,
  venueContract,
  venueManaAmount,
  type EthereumChainId,
  type EthereumPurchaseIntent,
  type EthereumVenue,
  type SendStep,
} from "@shop/market/lib/sendIntent";
import { ERC20_ABI } from "@shop/market/lib/contracts";
import { ReviewEndedError } from "@shop/model/review";
import { balanceAt, callAt, estimateGasAt, headBlock, quoteFeeTerms, receiptOf, type FeeTerms } from "./chain";
import type { SendLock } from "./lock";
import { recordsOf, settleRecord, unresolved, type RecordStore, type SendRecord } from "./records";
import { resolveRecord } from "./resolve";
import { SendRefusedError } from "./sender";
import { ethereumMana, purchaseKey, screenStep, spenderLabel, venueOf, venueState, type EthereumPurchase } from "./venue";

/**
 * The gas a purchase step may take before its approve has landed, when it can't be estimated yet. Measured on a fork of
 * Ethereum mainnet against open listings (block 26635278): a legacy order 221,620 (LAND) and 230,766 (an L1
 * collection), an Estate's 273,081, a trade 296,879 (LAND) and 339,013 (an Estate), a NAME registration 300,867
 * (286,430 at most on chain). Each leaves room for the 20% margin an estimate gets once the approve lands; a step past
 * its ceiling then shows the fee as moved, and nothing more is sent until it is confirmed again.
 */
export const BUY_GAS_CEILING = { legacy: 300_000n, estate: 400_000n, trade: 480_000n, name: 400_000n } as const;
/**
 * MANA's approve from a zero allowance: 46,448 gas measured on the same fork. It is estimated before signing when it can
 * be; after a reset it can only be once the reset lands, so the review confirms this ceiling for both.
 */
export const APPROVE_GAS_CEILING = 80_000n;
const APPROVE_FROM_ZERO_GAS = 46_448n;
/** The margin over an estimate a step's gas limit gets. */
export const GAS_MARGIN_PCT = 120n;
/** How long a sent step is watched before it reads as unconfirmed (it may still be mined). */
export const UNCONFIRMED_AFTER_MS = 15 * 60 * 1000;
/** A settled record older than this no longer sets the purchase's state: a new review starts from the chain. */
export const SETTLED_RECENT_MS = 60 * 60 * 1000;
const RECEIPT_POLL_MS = 3_000;

const withMargin = (gas: bigint) => (gas * GAS_MARGIN_PCT + 99n) / 100n;

/** What the review shows and what confirming binds. */
export type Review = { spender: string; price: bigint; approve: bigint | null; fee: { likely: bigint; max: bigint }; steps: readonly ShopEthereumStep[] };

type Plan = {
  venue: EthereumVenue;
  approve: { token: string; spender: string; amount: bigint; reset: boolean } | null;
  /** Each approve transaction's gas (the reset's too), and the purchase's. */
  gas: { approve: bigint | null; buy: bigint };
  terms: FeeTerms;
  review: Review;
  ethBalance: bigint | null;
};

type Step = { step: SendStep; state: ShopEthereumSentStep["state"]; fee?: bigint; hash?: Hex };

export type PurchaseView = {
  funds: ShopEthereumFunds | "checking";
  review: Review | null;
  send: ShopEthereumSendState | null;
  txUrlHash: Hex | null;
  mustStayOpen: boolean;
  busy: boolean;
};

export type PurchaseDeps = {
  chainId: EthereumChainId;
  account: string;
  provider: () => RequestProvider | null;
  records: RecordStore;
  /** The account's send lock, the sender's own: the records are written only while it is held. */
  lock: SendLock;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const IDLE: PurchaseView = { funds: "checking", review: null, send: null, txUrlHash: null, mustStayOpen: false, busy: false };

/** One purchase's store: its view, and the actions the screens call. */
export class EthereumPurchaseStore {
  private view: PurchaseView = IDLE;
  private plan: Plan | null = null;
  private steps: Step[] = [];
  private pendingFee: Plan | null = null;
  private run: { cancelled: boolean } | null = null;
  private readonly listeners = new Set<() => void>();
  private started = false;

  constructor(
    readonly purchase: EthereumPurchase,
    private readonly deps: PurchaseDeps,
  ) {}

  get key(): string {
    return purchaseKey(this.purchase, this.deps.chainId);
  }

  snapshot = (): PurchaseView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(next: Partial<PurchaseView>): void {
    this.view = { ...this.view, ...next };
    for (const listener of this.listeners) listener();
  }

  /** Starts once: from the records when the purchase has some, else a fresh review. */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.fromRecords().then((recovered) => (recovered ? undefined : this.refresh()));
  }

  /** Reads the balances and the fee again (the checks' Retry, or back from Buy MANA / Buy ETH). */
  refresh = async (): Promise<void> => {
    if (this.view.busy || this.view.mustStayOpen) return;
    this.set({ busy: true, funds: "checking", review: null });
    try {
      const result = await this.makePlan();
      if (result.kind === "plan") {
        this.plan = result.plan;
        this.set({ funds: result.funds, review: result.plan.review, send: null });
      } else if (result.kind === "ended") {
        this.plan = null;
        this.set({ funds: result.funds, review: null, send: { kind: "failed", reason: "rejected", ...(result.cause ? { cause: result.cause } : {}), steps: [] } });
      } else {
        this.plan = null;
        this.set({ funds: result.funds, review: null });
      }
    } finally {
      this.set({ busy: false });
    }
  };

  /** Confirms what the review shows, with its fee as the ceiling, and starts sending. */
  confirm = async (): Promise<void> => {
    const plan = this.plan;
    if (!plan || this.view.busy || this.view.mustStayOpen) return;
    const intent = this.intentFor(plan, plan.approve);
    if (!intent) return this.fail("rejected", null);
    this.steps = stepsOf(plan).map((step) => ({ step, state: "waiting" as const }));
    await this.send(confirmIntent(intent), plan);
  };

  /** After the fee moved: binds the new ceiling and sends the steps left. */
  confirmFee = async (): Promise<void> => {
    const next = this.pendingFee;
    if (!next || this.view.busy || this.view.mustStayOpen) return;
    const done = (step: SendStep) => this.steps.some((s) => s.step === step && s.state === "confirmed");
    // What was mined stays done: an approve that landed takes none, a reset that landed leaves the approve alone.
    const approve = done("approve") || next.approve === null ? null : done("reset") ? { ...next.approve, reset: false } : next.approve;
    const intent = this.intentFor(next, approve);
    if (!intent) return this.fail("rejected", null);
    this.pendingFee = null;
    await this.send(confirmIntent(intent), next);
  };

  /** Stops waiting for steps not sent yet (the page or the purchase is gone); what was sent goes on. */
  cancel(): void {
    if (this.run) this.run.cancelled = true;
  }

  private intentFor(plan: Plan, approve: Plan["approve"]): EthereumPurchaseIntent | null {
    const intent: EthereumPurchaseIntent = {
      kind: "ethereumPurchase",
      account: this.deps.account.toLowerCase(),
      chainId: this.deps.chainId,
      venue: plan.venue,
      approve,
      fee: { maxFeePerGas: plan.terms.maxFeePerGas, maxPriorityFeePerGas: plan.terms.maxPriorityFeePerGas, gas: { approve: approve ? plan.gas.approve : null, buy: plan.gas.buy } },
    };
    try {
      checkEthereumPurchaseIntent(intent, this.deps.chainId, this.deps.now());
      return intent;
    } catch {
      return null;
    }
  }

  private async makePlan(): Promise<{ kind: "plan"; plan: Plan; funds: ShopEthereumFunds } | { kind: "ended"; cause: ShopEthereumRefusal | null; funds: ShopEthereumFunds } | { kind: "unknown"; funds: ShopEthereumFunds }> {
    const { chainId, account } = this.deps;
    const venue = venueOf(this.purchase, account, chainId);
    const unknown = (needed: bigint) => ({ kind: "unknown" as const, funds: { mana: { needed, balance: null }, eth: null } });
    if (!venue) return unknown(0n);
    const needed = venueManaAmount(venue);
    const spender = venueContract({ venue } as EthereumPurchaseIntent);
    let block: bigint;
    try {
      block = await headBlock(chainId);
    } catch {
      return unknown(needed);
    }
    const mana = ethereumMana(chainId);
    const [manaBalance, ethBalance, allowance, terms, state] = await Promise.all([
      callAt(chainId, block, { address: mana, abi: ERC20_ABI, functionName: "balanceOf", args: [account] }).then((v) => v as bigint).catch(() => null),
      balanceAt(chainId, account, block).catch(() => null),
      callAt(chainId, block, { address: mana, abi: ERC20_ABI, functionName: "allowance", args: [account, spender] }).then((v) => v as bigint).catch(() => null),
      quoteFeeTerms(chainId).catch(() => null),
      venueState(venue, chainId, block, this.deps.now()),
    ]);
    const noFee = { mana: { needed, balance: manaBalance }, eth: null };
    if (state.kind === "ended") return { kind: "ended", cause: pairedCause(state.cause, venue), funds: noFee };
    if (state.kind === "unknown" || allowance === null || terms === null) return { kind: "unknown", funds: noFee };
    // An allowance that is set but short is reset to zero first: Ethereum's MANA won't change one nonzero to another.
    const approve = allowance >= needed ? null : { token: mana, spender, amount: needed, reset: allowance > 0n };
    const draft = { kind: "ethereumPurchase" as const, account, chainId, venue, approve, fee: { maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, gas: { approve: null, buy: 1n } } };
    let approveEstimate: bigint | null = null;
    let buyEstimate: bigint;
    try {
      if (approve) approveEstimate = await estimateGasAt(chainId, { from: account, to: mana, data: (approve.reset ? resetCallData(draft) : approveCallData(draft))! }, block);
      buyEstimate = approve ? ceilingFor(venue) : await estimateGasAt(chainId, { from: account, to: spender, data: venueCallData(draft) }, block);
    } catch {
      const again = await venueState(venue, chainId, block, this.deps.now());
      return again.kind === "ended" ? { kind: "ended", cause: pairedCause(again.cause, venue), funds: noFee } : { kind: "unknown", funds: noFee };
    }
    const approveGas = approveEstimate === null ? null : approve?.reset ? maxOf(withMargin(approveEstimate), APPROVE_GAS_CEILING) : withMargin(approveEstimate);
    const gas = { approve: approveGas, buy: approve ? buyEstimate : withMargin(buyEstimate) };
    const approves = approve === null ? 0n : approve.reset ? 2n : 1n;
    const max = ((gas.approve ?? 0n) * approves + gas.buy) * terms.maxFeePerGas;
    const likelyApprove = approveEstimate === null ? 0n : approve?.reset ? approveEstimate + APPROVE_FROM_ZERO_GAS : approveEstimate;
    const likely = (likelyApprove + buyEstimate) * (terms.baseFeePerGas + terms.maxPriorityFeePerGas);
    const price = venue.kind === "trade" && venue.trade.received[0]?.assetType === 2n ? (this.purchase.kind === "trade" ? (this.purchase.manaQuote ?? needed) : needed) : needed;
    const steps: ShopEthereumStep[] = [...(approve ? ["approve" as const] : []), screenStep(this.purchase, "buy")];
    const review: Review = { spender: spenderLabel(this.purchase), price, approve: approve ? approve.amount : null, fee: { likely, max }, steps };
    return {
      kind: "plan",
      plan: { venue, approve, gas, terms, review, ethBalance },
      funds: { mana: { needed, balance: manaBalance }, eth: { likelyFee: likely, maxFee: max, balance: ethBalance } },
    };
  }

  /**
   * The steps as the screens show them: a reset and its approve are one approve step, on its way from the reset's
   * broadcast until the approve is mined (a reset that landed with nothing sent after it is waiting), at their two fees.
   */
  private screenSteps(): ShopEthereumSentStep[] {
    const reset = this.steps.find((s) => s.step === "reset");
    const shown: ShopEthereumSentStep[] = [];
    for (const s of this.steps) {
      if (s.step === "reset") continue;
      if (s.step === "approve" && reset) {
        const fees = [reset.fee, s.fee].filter((fee): fee is bigint => fee !== undefined);
        const state: ShopEthereumSentStep["state"] =
          s.state !== "waiting" ? s.state : reset.state === "failed" ? "failed" : reset.state === "sent" || (reset.state === "confirmed" && this.view.mustStayOpen) ? "sent" : "waiting";
        shown.push({ step: "approve", state, ...(fees.length > 0 ? { fee: fees.reduce((a, b) => a + b, 0n) } : {}) });
        continue;
      }
      shown.push({ step: screenStep(this.purchase, s.step), state: s.state, ...(s.fee !== undefined ? { fee: s.fee } : {}) });
    }
    return shown;
  }

  private fail(reason: "rejected" | "reverted" | "dropped", cause: ShopEthereumRefusal | null): void {
    const steps = this.screenSteps();
    this.set({
      send: reason === "rejected" ? { kind: "failed", reason, ...(cause ? { cause } : {}), steps } : { kind: "failed", reason, steps },
      mustStayOpen: false,
      busy: false,
    });
  }

  private async send(intent: ConfirmedIntent<EthereumPurchaseIntent>, plan: Plan): Promise<void> {
    const provider = this.deps.provider();
    if (!provider) return this.fail("rejected", null);
    const run = { cancelled: false };
    this.run = run;
    const wallet = intentProvider(provider, intent, () => !run.cancelled);
    this.set({ busy: true, mustStayOpen: true, review: null, send: { kind: "sending", steps: this.screenSteps() } });
    for (const step of stepsOf(intent)) {
      const current = this.steps.find((s) => s.step === step)!;
      if (current.state === "confirmed") continue;
      const tx = await this.stepTransaction(intent, plan, step);
      if (tx.kind === "moved") return this.feeMoved(intent, tx.plan);
      if (tx.kind === "failed") return this.fail("rejected", tx.cause);
      let hash: Hex;
      try {
        hash = (await wallet.request({ method: "eth_sendTransaction", params: [sendRequestParams(tx.request)] })) as Hex;
      } catch (e) {
        if (e instanceof SendRefusedError && e.reason === "pending") {
          // Another tab or dialog has a step of this purchase on its way. This one sent nothing, so it can close.
          this.set({ mustStayOpen: false });
          if (!(await this.fromRecords())) return this.fail("rejected", null);
          return this.set({ busy: false });
        }
        if (e instanceof SendRefusedError && e.reason === "fee") {
          const moved = await this.replan(intent, plan, step);
          return moved ? this.feeMoved(intent, moved) : this.fail("rejected", null);
        }
        if (e instanceof ReviewEndedError) return this.fail("rejected", null);
        return this.fail("rejected", e instanceof SendRefusedError ? e.cause : null);
      }
      current.state = "sent";
      current.hash = hash;
      this.set({ busy: false, txUrlHash: hash, send: { kind: "sending", steps: this.screenSteps() } });
      const outcome = await this.watch(hash);
      if (outcome.kind === "unconfirmed") return this.set({ send: { kind: "unconfirmed" }, mustStayOpen: false });
      if (outcome.kind !== "success") {
        current.state = outcome.kind === "reverted" ? "failed" : "waiting";
        if (outcome.fee !== null) current.fee = outcome.fee;
        return this.fail(outcome.kind === "reverted" ? "reverted" : "dropped", null);
      }
      current.state = "confirmed";
      if (outcome.fee !== null) current.fee = outcome.fee;
      this.set({ send: { kind: "sending", steps: this.screenSteps() } });
      if (step !== "buy" && run.cancelled) return this.fail("rejected", null);
    }
    this.complete(plan);
  }

  private complete(plan: Plan): void {
    const done = this.screenSteps().map((s) => ({ ...s, state: "confirmed" as const }));
    this.set({
      send: { kind: "complete", item: this.purchase.item, price: plan.review.price, steps: done as never },
      mustStayOpen: false,
      busy: false,
    });
  }

  /** The step's transaction at today's fee, or `moved` when it no longer fits the confirmed ceiling. */
  private async stepTransaction(
    intent: EthereumPurchaseIntent,
    plan: Plan,
    step: SendStep,
  ): Promise<{ kind: "send"; request: Parameters<typeof sendRequestParams>[0] } | { kind: "moved"; plan: Plan } | { kind: "failed"; cause: ShopEthereumRefusal | null }> {
    const { chainId, account } = this.deps;
    let terms: FeeTerms;
    let gas: bigint;
    const to = step === "buy" ? venueContract(intent) : intent.approve!.token;
    const data = step === "reset" ? resetCallData(intent)! : step === "approve" ? approveCallData(intent)! : venueCallData(intent);
    const ceiling = step === "buy" ? intent.fee.gas.buy : intent.fee.gas.approve!;
    try {
      terms = await quoteFeeTerms(chainId);
      if ((step === "buy" && intent.approve !== null) || (step === "approve" && intent.approve?.reset)) {
        // The step before it has landed: this one can be estimated now, and must fit what was confirmed for it.
        const block = await headBlock(chainId);
        gas = withMargin(await estimateGasAt(chainId, { from: account, to, data }, block));
      } else gas = ceiling;
    } catch {
      const block = await headBlock(chainId).catch(() => null);
      const state = block === null ? null : await venueState(intent.venue, chainId, block, this.deps.now());
      return { kind: "failed", cause: state?.kind === "ended" ? pairedCause(state.cause, intent.venue) : null };
    }
    if (gas > ceiling || terms.maxFeePerGas > intent.fee.maxFeePerGas) {
      return { kind: "moved", plan: { ...plan, terms, gas: { approve: step === "buy" ? plan.gas.approve : maxOf(gas, plan.gas.approve ?? 0n), buy: step === "buy" ? gas : plan.gas.buy } } };
    }
    const tip = terms.maxPriorityFeePerGas < intent.fee.maxPriorityFeePerGas ? terms.maxPriorityFeePerGas : intent.fee.maxPriorityFeePerGas;
    return { kind: "send", request: { chainId, from: account.toLowerCase(), to, data, value: 0n, gas, maxFeePerGas: terms.maxFeePerGas, maxPriorityFeePerGas: tip } };
  }

  /** The step's plan at today's fee when it no longer fits what was confirmed; null when it fits or can't be read. */
  private async replan(intent: EthereumPurchaseIntent, plan: Plan, step: SendStep): Promise<Plan | null> {
    const next = await this.stepTransaction(intent, plan, step);
    return next.kind === "moved" ? next.plan : null;
  }

  private feeMoved(intent: EthereumPurchaseIntent, next: Plan): void {
    const left = this.steps.filter((s) => s.state !== "confirmed");
    const gasOf = (s: Step, gas: Plan["gas"] | EthereumPurchaseIntent["fee"]["gas"]) => (s.step === "buy" ? gas.buy : (gas.approve ?? 0n));
    const confirmedMax = left.reduce((sum, s) => sum + gasOf(s, intent.fee.gas), 0n) * intent.fee.maxFeePerGas;
    const max = left.reduce((sum, s) => sum + gasOf(s, next.gas), 0n) * next.terms.maxFeePerGas;
    const likely = left.reduce((sum, s) => sum + gasOf(s, next.gas), 0n) * (next.terms.baseFeePerGas + next.terms.maxPriorityFeePerGas);
    this.pendingFee = next;
    const steps = this.screenSteps().map((s) => ({ ...s, state: s.state === "confirmed" ? ("confirmed" as const) : ("waiting" as const) }));
    this.set({
      send: { kind: "fee-moved", steps, confirmedMax, fee: { likely, max }, ethBalance: next.ethBalance ?? 0n },
      mustStayOpen: false,
      busy: false,
    });
  }

  /** Watches a sent step to its receipt, up to the unconfirmed window; a used nonce with no receipt is a dropped step. */
  private async watch(hash: Hex): Promise<{ kind: "success" | "reverted" | "dropped"; fee: bigint | null } | { kind: "unconfirmed" }> {
    const started = this.deps.now();
    for (;;) {
      try {
        const receipt = await receiptOf(this.deps.chainId, hash);
        if (receipt) return { kind: receipt.status, fee: receipt.fee };
      } catch {
        // A failed read is no answer: keep watching.
      }
      if (this.deps.now() - started >= UNCONFIRMED_AFTER_MS) {
        const record = this.deps.records.read(this.deps.account).find((r) => r.hash === hash);
        if (record) {
          const resolved = await resolveRecord(this.deps.chainId, this.deps.account, record).catch(() => record);
          if (resolved.outcome === "dropped") return { kind: "dropped", fee: null };
          if (resolved.outcome === "success" || resolved.outcome === "reverted") return { kind: resolved.outcome, fee: resolved.fee ? BigInt(resolved.fee) : null };
        }
        return { kind: "unconfirmed" };
      }
      await this.deps.sleep(RECEIPT_POLL_MS);
    }
  }

  /** Watches a step found on its way in the records, then shows how the records settle. */
  private async follow(hash: Hex): Promise<void> {
    const { account, chainId, lock, records } = this.deps;
    await this.watch(hash);
    const record = records.read(account).find((r) => r.hash === hash);
    if (record && unresolved(record)) {
      const resolved = await resolveRecord(chainId, account, record).catch(() => record);
      // Without the lock or the storage nothing is written: the records are read from the chain again next time.
      if (resolved !== record) await lock(account, async () => settleRecord(records, account, resolved)).catch(() => undefined);
    }
    await this.fromRecords();
  }

  /**
   * The purchase's state from the account's records, when they say something: a step still on its way is shown and
   * watched; a recent settled one shows how it ended. Answers whether the records set the state.
   */
  private async fromRecords(): Promise<boolean> {
    const { account, chainId } = this.deps;
    const records = recordsOf(this.deps.records.read(account), this.key).filter((r) => r.outcome !== "refused");
    if (records.length === 0) return false;
    const now = this.deps.now();
    const resolved: SendRecord[] = [];
    for (const record of records) resolved.push(unresolved(record) ? await resolveRecord(chainId, account, record).catch(() => record) : record);
    const open = resolved.filter(unresolved);
    const recent = resolved.filter((r) => !unresolved(r) && now - r.sentAt < SETTLED_RECENT_MS);
    if (open.length === 0 && recent.length === 0) return false;
    const last = (step: SendStep) => [...resolved].reverse().find((r) => r.step === step);
    const reset = last("reset");
    const approve = last("approve");
    const buy = last("buy");
    const stepOf = (step: SendStep, record: SendRecord | undefined): Step => ({
      step,
      state: record ? stateOf(record) : "waiting",
      ...(record?.fee ? { fee: BigInt(record.fee) } : {}),
      ...(record ? { hash: record.hash } : {}),
    });
    this.steps = [...(reset ? [stepOf("reset", reset)] : []), ...(reset || approve ? [stepOf("approve", approve)] : []), stepOf("buy", buy)];
    const hash = (buy ?? approve ?? reset)!.hash;
    if (open.length > 0) {
      const old = open.every((r) => now - r.sentAt >= UNCONFIRMED_AFTER_MS);
      this.set({ review: null, txUrlHash: hash, send: old ? { kind: "unconfirmed" } : { kind: "sending", steps: this.screenSteps() } });
      if (!old) void this.follow(open[open.length - 1]!.hash);
      return true;
    }
    if (buy?.outcome === "success") {
      const price = venueOf(this.purchase, account, chainId);
      this.set({ txUrlHash: hash, send: { kind: "complete", item: this.purchase.item, price: price ? venueManaAmount(price) : 0n, steps: this.screenSteps().map((s) => ({ ...s, state: "confirmed" as const })) as never } });
      return true;
    }
    if (buy?.outcome === "reverted" || approve?.outcome === "reverted" || reset?.outcome === "reverted") {
      this.set({ txUrlHash: hash });
      this.fail("reverted", null);
      return true;
    }
    if (buy?.outcome === "dropped" || approve?.outcome === "dropped" || reset?.outcome === "dropped") {
      this.set({ txUrlHash: hash });
      this.fail("dropped", null);
      return true;
    }
    // An approve (or its reset) went through and the rest was never sent (the page closed in between).
    this.set({ txUrlHash: hash });
    this.fail("rejected", null);
    return true;
  }
}

function stateOf(record: SendRecord): ShopEthereumSentStep["state"] {
  if (record.outcome === "success") return "confirmed";
  if (record.outcome === "reverted") return "failed";
  if (record.outcome === undefined) return "sent";
  return "waiting";
}

const maxOf = (a: bigint, b: bigint): bigint => (a > b ? a : b);

function ceilingFor(venue: EthereumVenue): bigint {
  if (venue.kind === "legacy") return venue.fingerprint ? BUY_GAS_CEILING.estate : BUY_GAS_CEILING.legacy;
  return BUY_GAS_CEILING[venue.kind];
}

/** A cause fits its step: a listing's for a purchase, the NAME's for a registration, none otherwise. */
export function pairedCause(cause: ShopEthereumRefusal | null, venue: EthereumVenue): ShopEthereumRefusal | null {
  if (cause === null) return null;
  if (venue.kind === "name") return cause === "name-taken" ? cause : null;
  return cause === "sold" || cause === "listing-ended" ? cause : null;
}

/** Whether `e` is a refusal before the network (nothing sent). */
export const refusedBeforeNetwork = (e: unknown): boolean => e instanceof SendRefusedError || e instanceof IntentRefusedError;
