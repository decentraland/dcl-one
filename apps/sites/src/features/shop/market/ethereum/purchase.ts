// One email-account purchase on Ethereum, as a store the screens render (`useEthereumPurchase.ts`): what it needs (the
// account's MANA and ETH, the fee of each step), what the review shows, and how its sending goes. The store is kept per
// account and purchase in this page, so a closed and reopened dialog finds the same purchase, and it starts from the
// account's records, so a reload finds what was sent: a sent step is watched to its receipt, never sent again. One the
// network never got reads as not confirmed, and a new review may replace it at its own nonce (`sender.ts`). What was
// confirmed goes on when the dialog or the page is left, and stops when the account signs out or changes. The approval the
// account's offers share, an offer's cancel and a transfer are sent the same way, and end in `done`: nothing is left to send.
import { stringify, type Hex } from "viem";

import type { ShopEthereumFunds, ShopEthereumRefusal, ShopEthereumSendState, ShopEthereumSentStep, ShopEthereumStep } from "@dcl/one-ui";
import { actionGasCeiling, ETHEREUM_ACTIONS } from "@shop/market/lib/ethereumActions";
import { confirmIntent, intentProvider, type ConfirmedIntent, type RequestProvider } from "@shop/market/lib/intentProvider";
import {
  checkEthereumPurchaseIntent,
  hasCall,
  isRefusedContract,
  maxPriorityFee,
  sendRequestParams,
  stepsOf,
  venueContract,
  venueManaAmount,
  handsRecord,
  stepCall,
  TRANSFER_GAS_CEILING,
  rentGasCeiling,
  RENT_PARCELS_CEILING,
  type EthereumChainId,
  type EthereumPurchaseIntent,
  type EthereumVenue,
  type SendStep,
} from "@shop/market/lib/sendIntent";
import { ERC20_ABI, ERC721_ABI, latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { balanceAt, callAt, codeAt, estimateGasAt, headAtLeast, headBlock, onceBlockIsThere, pendingNonce, quoteFeeTerms, receiptOf, type FeeTerms, type Sleep } from "./chain";
import { isContractCode } from "@shop/model/address";
import { landNetwork } from "@shop/land/contracts";
import { isContractOnOtherChain } from "../purchase/recipient";
import { SendLockUnavailableError, TurnTakenError, type SendLock, type Turn } from "./lock";
import { dismissRecords, feeFloor, minedFloor, notePrice, onChain, recordsOf, settleRecords, unresolved, type RecordStore, type SendRecord } from "./records";
import { droppedRecord, LOST_AFTER_MS, minedRecord, nonceFor, resolveRecords, rivalIn, standingOf } from "./resolve";
import { actionAgain, actionDone, removalOf, type ActionDone } from "./actions";
import { ethereumWalletNow, holdWallet, type EthereumWallet } from "./capability";
import { SendRefusedError } from "./sender";
import { ethereumMana, isRent, isUsdPegged, pairedCause, purchaseKey, recordIsWith, rentFactsOf, rentTerms, readsStand, rivals, saleFloor, screenStep, spenderLabel, transferredToken, transfersOf, venueOf, venueState, waitsForNobody, whyItFailed, type EthereumPurchase, type RentFacts } from "./venue";

/**
 * The gas a purchase step may take before its approve has landed, when it can't be estimated yet. Measured on a fork of
 * Ethereum mainnet against open listings (block 26635278): a legacy order 221,620 (LAND) and 230,766 (an L1
 * collection), an Estate's 273,081, a trade 296,879 (LAND) and 339,013 (an Estate), a NAME registration 300,867
 * (286,430 at most on chain). Each leaves room for the 20% margin an estimate gets once the approve lands; a step past
 * its ceiling then shows the fee as moved, and nothing more is sent until it is confirmed again.
 */
export const BUY_GAS_CEILING = { legacy: 300_000n, estate: 400_000n, trade: 480_000n, name: 400_000n } as const;
/**
 * The gas those purchases took on that fork, the most of each kind: what a wallet's purchase likely costs once its approve
 * lands, where the ceiling above is only the most the review lets it take.
 */
const BUY_GAS_MEASURED = { legacy: 230_766n, estate: 273_081n, landTrade: 296_879n, estateTrade: 339_013n } as const;
/**
 * MANA's approve from a zero allowance: 46,448 gas measured on the same fork. It is estimated before signing when it can
 * be; after a reset it can only be once the reset lands, so the review confirms this ceiling for both.
 */
export const APPROVE_GAS_CEILING = 80_000n;
const APPROVE_FROM_ZERO_GAS = 46_448n;
/**
 * What taking over a used NAME's ENS record takes, a send of its own once the NAME is bought: it can't be estimated before.
 * Measured on mainnet over 24 NAMEs, and the most its action may take.
 */
const RECORD_GAS = { measured: 44_266n, ceiling: ETHEREUM_ACTIONS.takeRecord.gasCeiling } as const;
/** The margin over an estimate a step's gas limit gets. */
export const GAS_MARGIN_PCT = 120n;
/** How long a sent step is watched before it reads as unconfirmed (it may still be mined). */
export const UNCONFIRMED_AFTER_MS = 15 * 60 * 1000;
/**
 * How long a settled record sets the purchase's state, from when this browser learned how it ended (a step can be read,
 * or replaced, long after it was sent). After that a new review starts from the chain.
 */
export const SETTLED_RECENT_MS = 60 * 60 * 1000;
const RECEIPT_POLL_MS = 3_000;
/** How often a step sent a while ago is looked for in the pool, to tell whether the network ever got it. */
const LOST_CHECK_MS = 30_000;

const withMargin = (gas: bigint) => (gas * GAS_MARGIN_PCT + 99n) / 100n;

/**
 * A transfer's own step's gas, from its estimate, as the review and a send refused for its gas both take it: with its
 * margin, up to what a transfer may take. Null past that: only a contract that gets the token takes so much, and what it
 * would do with it isn't known.
 */
const transferGas = (estimate: bigint): bigint | null => (estimate > TRANSFER_GAS_CEILING ? null : minOf(withMargin(estimate), TRANSFER_GAS_CEILING));

/** A tip `venue` may not offer (`checkSendIntent`): past it, the lost tries it would take the place of can't be outbid. */
const pastItsTip = (venue: EthereumVenue, terms: FeeTerms) => terms.maxPriorityFeePerGas > maxPriorityFee(venue);

/**
 * The most the base fee can be two blocks from now: it rises by an eighth a block at most. A fee quoted before the lock,
 * the reads and the signature can be a block old when the step is broadcast, and one left under the base fee is stuck.
 */
const inTwoBlocks = (baseFee: bigint) => (baseFee * 81n + 63n) / 64n;

/**
 * What the review shows and what confirming binds. `allowanceLeft`: what a purchase by a trade leaves of the allowance the
 * account's offers count on, 0n for a price in USD (its allowance is its cap); null when it doesn't touch that one.
 * `transfer`: a transfer's alone. `replaces`: an offer's acceptance that takes the place of another send of the token, which
 * the network lost and which can still be the one that goes through. A used NAME's `fee` and `steps` count taking over its ENS
 * record, which another action sends after it (`takeRecord`), unless the account controls it already.
 */
export type Review = {
  spender: string;
  price: bigint;
  approve: bigint | null;
  fee: { likely: bigint; max: bigint };
  steps: readonly ShopEthereumStep[];
  allowanceLeft: bigint | null;
  transfer?: TransferReview;
  replaces?: true;
  rent?: RentReview;
};

/**
 * A rent as it will be sent: who may deploy to the LAND meanwhile (`operator`, the account unless the page named another), for
 * how many days. `contract` and `onPolygon`: as a transfer's (null when Polygon didn't answer), for an operator that isn't
 * the account; false for the account.
 */
export type RentReview = { operator: string; days: number; contract: boolean; onPolygon: boolean | null };

/**
 * Who a transfer is for, as it will be sent: what its screen shows, never what was typed. `contract`: a contract lives at
 * that address. `onPolygon`: one does on Polygon and nothing does here, so what is sent may have nobody to move it; null
 * when nothing is here and Polygon didn't answer.
 * `earlier`: who the transfers of this token that the network lost were for, the newest first. This one takes
 * their place, and any of them can still be the one that arrives. `acceptances`: how many offers on this token the account
 * accepted that the network lost: any of them can still be the one that arrives too, and its buyer gets the token.
 */
export type TransferReview = { to: string; contract: boolean; onPolygon: boolean | null; earlier: readonly string[]; acceptances: number };

/**
 * Nothing is left to send. `approved`: the allowance covers the offers as they were given, and no purchase is on its way.
 * `cancelled`: the offer can't be accepted any more. `transferred`: the recipient has the token. `unlisted`: nobody can take the listing any more.
 * `taken-back`: the Rentals contract gave the LAND back. `steps`: what was sent
 * here for it, none when nothing had to be.
 */
export type Done = {
  kind: "approved" | "cancelled" | "transferred" | "rented" | ActionDone;
  steps: readonly ShopEthereumSentStep[];
  /** The removal of an older listing took down another one of the same token, not the one reviewed: its call names only the token. */
  another?: true;
  /** A transfer that went through, learned from the account's records while who holds its token now couldn't be read: it may have come back since. */
  unverified?: true;
};

type Plan = {
  venue: EthereumVenue;
  approve: { token: string; spender: string; amount: bigint; reset: boolean } | null;
  /** Each approve transaction's gas (the reset's too), and the purchase's. */
  gas: { approve: bigint | null; buy: bigint };
  terms: FeeTerms;
  review: Review;
  /** Whether the NAME bought leaves its ENS record to take over. */
  record: boolean;
  ethBalance: bigint | null;
  clock: EthereumPurchaseIntent["clock"];
};

/**
 * A review's plan, why there is none (`ended`; `done`: nothing to send; `behind` another purchase that is on its way), or
 * `unknown` when something it needs can't be read.
 */
type Planned = { kind: "plan"; plan: Plan; funds: ShopEthereumFunds } | { kind: "ended"; cause: ShopEthereumRefusal | null; funds: ShopEthereumFunds } | { kind: "behind"; another: Hex; earlierTransfer: boolean; funds: ShopEthereumFunds } | { kind: "done" | "unknown"; funds: ShopEthereumFunds };

type Step = { step: SendStep; state: ShopEthereumSentStep["state"]; fee?: bigint; hash?: Hex };

export type PurchaseView = {
  funds: ShopEthereumFunds | "checking";
  review: Review | null;
  send: ShopEthereumSendState | null;
  done: Done | null;
  txUrlHash: Hex | null;
  /** `unconfirmed` because the network doesn't know the step: a new review may take its place. */
  replaceable: boolean;
  /**
   * This browser can't read or keep the account's purchase history (blocked or full storage, or something in it that
   * doesn't read), so nothing can be sent from it: the account has to free it up or use another one.
   */
  historyBlocked: boolean;
  /**
   * Another purchase of the account is on its way, by its step's `hash` when this browser has it: this one can't be reviewed
   * or sent until that one ends, as it may spend the MANA, or the allowance, this one counts on. `earlierTransfer`: it is an
   * earlier transfer of the same token to someone else (`nonceFor`), which may not end by itself.
   */
  waitsForAnother: { hash: Hex | null; earlierTransfer: boolean } | null;
  /** A transfer that didn't go through, or has nothing left to give: who another transfer of this account's took the token to, if one did. */
  wentTo: string | null;
  /**
   * A transfer that stopped before it was sent: who the account's earlier ones of this token are for, when the network may
   * still take one, the newest first. This try sent nothing, and they can still go through.
   */
  stillOut: readonly string[];
  /**
   * A NAME's transfer that stopped with its record given and the NAME not: whether the account still has the NAME, as read
   * once it stopped. Null when that couldn't be read, and for anything else.
   */
  stillHeld: boolean | null;
  /** The same transfer: whether its recipient still controls the NAME's record, as read then. Null when that couldn't be read, and for anything else. */
  stillGiven: boolean | null;
  /** Whether it is such a transfer, left halfway: so it is said, even when neither of the two above could be read. */
  halfway: boolean;
  /**
   * A used NAME bought here: the most ETH wei confirmed, with its purchase, for taking over its ENS record. Null when nothing was
   * confirmed for it: another purchase, a NAME whose record is the account's already, or one found again after a reload.
   */
  recordMax: bigint | null;
  /** `send` is what the last confirmation made here sent, or is sending: false for any other found in the records, such as another tab's. */
  sentHere: boolean;
  mustStayOpen: boolean;
  busy: boolean;
};

/** How a watched step ended, or why the watch did: `records` when what the records say now tells how. */
type Watched = { kind: "success" | "reverted"; fee: bigint | null; another?: boolean } | { kind: "records" } | { kind: "stale" };

export type PurchaseDeps = {
  chainId: EthereumChainId;
  account: string;
  provider: () => RequestProvider | null;
  records: RecordStore;
  /** The account's send lock, the sender's own: the records are written only while it is held. */
  lock: SendLock;
  /** One purchase at a time per account, from its first step to its last. */
  turn: Turn;
  now: () => number;
  sleep: Sleep;
  /** Whether the account is still the one signed in here: read again before every step. */
  signedIn: () => boolean;
};

export const IDLE: PurchaseView = { funds: "checking", review: null, send: null, done: null, txUrlHash: null, replaceable: false, historyBlocked: false, waitsForAnother: null, wentTo: null, stillOut: [], stillHeld: null, stillGiven: null, halfway: false, recordMax: null, sentHere: false, mustStayOpen: false, busy: false };

/** What a read says of the other send it waits for, where the token went and what a try left, before it answers. */
const UNREAD_LEFT = { waitsForAnother: null, wentTo: null, stillOut: [], stillHeld: null, stillGiven: null, halfway: false } satisfies Partial<PurchaseView>;

/** How a purchase that isn't bought ends; undefined for one that is, and for an offer's approval. A rent followed from its records after a reload ends rented too. */
const doneKindOf = (purchase: EthereumPurchase): Done["kind"] | undefined =>
  purchase.kind === "cancel" ? "cancelled" : purchase.kind === "transfer" ? "transferred" : isRent(purchase) ? "rented" : purchase.kind === "action" ? actionDone(purchase.action) : undefined;

const UNKNOWN_FUNDS: ShopEthereumFunds = { mana: { needed: 0n, balance: null }, eth: null };

/** How many times a review is read before it is left unread, as newer blocks come while it is. */
const REVIEW_TRIES = 3;

/** One purchase's store: its view, and the actions the screens call. */
export class EthereumPurchaseStore {
  private view: PurchaseView = IDLE;
  private plan: Plan | null = null;
  private steps: Step[] = [];
  private pendingFee: Plan | null = null;
  /** What the last confirmation made here sent: an earlier one's terms may be others. */
  private readonly hashes = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private started = false;
  /** The read that is being made for the review, for whoever asks meanwhile. */
  private reading: Promise<boolean> | null = null;
  /** The steps a try the network lost still had out when it was last read again: one may land later and be why a step is refused. */
  private lostOut: Hex[] = [];
  private ended = false;
  private turn = 0;

  constructor(
    private purchase: EthereumPurchase,
    private readonly deps: PurchaseDeps,
  ) {}

  /**
   * Takes the page's newer object for this same purchase: the listing's price, order, quote or fingerprint may have
   * changed. The next review is made from it, and so is one still being read; a review on screen, and what was confirmed,
   * keep the one they were made from. An offer's amounts are the form's, and a permission is the same purchase for every
   * token of its collection, so another offer, or the permission for another token, is read again at once: what was shown
   * for the old one is neither shown nor confirmed any more. So is another rent of the same LAND: another listing, period,
   * number of days, operator or Estate fingerprint (`rentTerms`).
   */
  adopt(purchase: EthereumPurchase): void {
    const before = this.purchase;
    const another =
      purchase.kind === "offer"
        ? stringify(purchase) !== stringify(before)
        : purchase.kind === "rent"
          ? before.kind !== "rent" || rentTerms(purchase) !== rentTerms(before)
          : purchase.kind === "action" && before.kind === "action" && stringify(purchase.token) !== stringify(before.token);
    this.purchase = purchase;
    if (!another) return;
    // A new fee waiting to be confirmed was for the old one: it goes even if the read below fails.
    if (this.pendingFee) {
      this.pendingFee = null;
      this.set({ send: null });
    }
    // One that is being read, or approved, is read again at its end (`latestPlan`, `readAfter`).
    void this.refresh();
  }

  get key(): string {
    return purchaseKey(this.purchase, this.deps.chainId);
  }

  get account(): string {
    return this.deps.account;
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

  /**
   * Takes the view: whatever was reading or watching before may finish, and writes nothing to it any more. The answer
   * tells whether this one still holds it.
   */
  private take(): () => boolean {
    const turn = ++this.turn;
    return () => turn === this.turn;
  }

  /**
   * Starts once: from the records when the purchase has some, else a fresh review. A read asked for meanwhile (an order of
   * ETH that ends, a Retry) waits for this one and is this one: made over it, it would put a review where a purchase on
   * its way is about to come back.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    const mine = this.take();
    const release = () => {
      if (this.reading === recovering) this.reading = null;
    };
    const recovering: Promise<boolean> = this.fromRecords(mine).then(
      (recovered) => {
        release();
        return recovered || !mine() ? this.view.done !== null : this.refresh();
      },
      (error: unknown) => {
        release();
        throw error;
      },
    );
    this.reading = recovering;
  }

  /**
   * The account signed out or changed: no step is sent from here any more, and nothing is watched for it. What was sent
   * goes on, on the chain, and its records are read again when the account is back.
   */
  end(): void {
    this.ended = true;
    this.take();
  }

  /**
   * Reads the balances and the fee again (the checks' Retry, or back from Buy MANA / Buy ETH). Over a step that isn't
   * confirmed yet it looks for that step again, and makes a new review only when the network doesn't know it. A purchase
   * known only from its records has no review to make: it is looked for again. Answers whether it is `done`.
   */
  refresh = (): Promise<boolean> => {
    if (this.reading) return this.reading;
    if (this.view.busy || this.view.mustStayOpen || this.view.send?.kind === "sending") return Promise.resolve(false);
    return this.read([]);
  };

  /** Reads what is left to do, keeping the read for whoever asks meanwhile. `sent`: the steps just sent for it. */
  private read(sent: Done["steps"]): Promise<boolean> {
    const reading = this.lookAgain(sent)
      .then(() => this.view.done !== null)
      .finally(() => {
        if (this.reading === reading) this.reading = null;
      });
    this.reading = reading;
    return reading;
  }

  private async lookAgain(sent: Done["steps"]): Promise<void> {
    const mine = this.take();
    const kept = this.purchase.kind === "kept";
    if (kept || (this.view.send?.kind === "unconfirmed" && !this.view.replaceable)) {
      this.set({ busy: true });
      // The buyer is waiting to learn how that step ended, so it is told however long ago another tab read it. With no
      // record left it may still go through, and the screen says so until there is a new review.
      const found = await this.fromRecords(mine, Infinity);
      if (!mine()) return;
      this.set({ busy: false });
      if (found) return;
      if (kept) return this.unsure();
    }
    // A failed try or a new fee read again keeps saying what the last read found until this one answers, even to a dialog
    // opened again meanwhile: the other send it waits for, where the token went, and what the try left. Any other screen
    // starts from none of it.
    const keeps = this.view.send?.kind === "failed" || this.view.send?.kind === "fee-moved";
    if (this.view.send?.kind === "unconfirmed") this.lostOut = this.stepsOut();
    this.set({ busy: true, funds: "checking", review: null, done: null, replaceable: false, historyBlocked: !this.readable(), ...(keeps ? {} : UNREAD_LEFT) });
    const result = await this.latestPlan();
    // A refusal may be a lost step's own doing (the NAME it registered is now taken): its records say how it ended first,
    // over none of what an earlier read found, as the other exits replace it.
    if (result.kind === "ended" && (await this.lostLanded())) {
      if (!mine()) return;
      this.set(UNREAD_LEFT);
      if (await this.fromRecords(mine, Infinity)) {
        this.lostShown();
        if (mine()) this.set({ busy: false });
        return;
      }
    }
    this.plan = result.kind === "plan" ? result.plan : null;
    const wentTo = result.kind === "ended" && result.cause === "moved" ? await this.whereItWent() : null;
    // A failure is on screen after a read that ends it again, waits for another send, or can't tell: what can still go and
    // what a NAME left halfway leaves are read again for it, so that it keeps saying them.
    const left = result.kind === "ended" || result.kind === "behind" || result.kind === "unknown" ? { stillOut: this.stillOut(), ...(await this.halfway()) } : null;
    if (!mine()) return;
    // What this read found takes the place of what was kept, in the same write as the screen it lands on.
    const found = { ...UNREAD_LEFT, wentTo };
    // Its recipient got it, and has passed it on since.
    if (wentTo !== null && wentTo === this.recipient()) this.set({ ...found, funds: result.funds, review: null, send: null, done: { kind: "transferred", steps: sent } });
    else if (result.kind === "plan") this.set({ ...found, funds: result.funds, review: result.plan.review, send: null });
    else if (result.kind === "ended") this.set({ ...found, funds: result.funds, review: null, ...left, send: { kind: "failed", reason: "rejected", ...(result.cause ? { cause: result.cause } : {}), steps: this.confirmedOnScreen() } });
    else if (result.kind === "done") this.set({ ...found, funds: result.funds, review: null, send: null, done: { kind: doneKindOf(this.purchase) ?? "approved", steps: sent } });
    else if (result.kind === "behind") this.set({ ...found, funds: result.funds, review: null, waitsForAnother: { hash: result.another, earlierTransfer: result.earlierTransfer }, ...left });
    else this.set({ ...found, funds: result.funds, review: null, waitsForAnother: null, ...left, ...this.withoutAnotherPending() });
    this.set({ busy: false });
  }

  /**
   * The steps of the try on screen that reached Ethereum, the rest as not sent, when one did: a failure read again keeps
   * them, so it never says that nothing was sent or charged after a NAME's record or an approval went, a step was turned
   * down (its fee paid), or an authorization was cleared and not replaced. A try the network lost shows no steps: they are
   * the ones its records gave (`fromRecords`), as it was tried again over them, and what it sent that never landed wasn't
   * sent: an approval lost after its reset landed leaves the authorization cleared, at the reset's fee.
   */
  private confirmedOnScreen(): ShopEthereumSentStep[] {
    const send = this.view.send;
    const steps = send?.kind === "failed" || send?.kind === "fee-moved" ? send.steps : send?.kind === "unconfirmed" ? this.screenSteps(false, true) : [];
    const went = (step: ShopEthereumSentStep) => step.state === "confirmed" || step.state === "failed" || step.cleared === true;
    return steps.some(went) ? steps.map((step) => (went(step) ? step : { step: step.step, state: "waiting" as const })) : [];
  }

  /** The hashes of this purchase's steps its records still have out. */
  private stepsOut(): Hex[] {
    return recordsOf(this.deps.records.show(this.deps.account), this.key)
      .filter(unresolved)
      .map((r) => r.hash);
  }

  /**
   * Whether the purchase's own step (a registration, a purchase, a transfer) that a lost try had out was mined since, read
   * from the chain into the records. Only that step can be why the next one is refused: an authorization or its reset that
   * landed leaves the refusal its own reason (the NAME someone else registered, the listing that sold).
   */
  private async lostLanded(): Promise<boolean> {
    const out = this.lostOut;
    if (out.length === 0) return false;
    const all = await this.resolved();
    return recordsOf(all, this.key).some((r) => r.step === "buy" && out.includes(r.hash) && (r.outcome === "success" || r.outcome === "reverted"));
  }

  /**
   * Once the records said how a lost step ended: one that reverted was said, and stops being why a later refusal goes to
   * the records, which leaves that refusal its own reason. One that went through stays, so a purchase read again is still
   * complete.
   */
  private lostShown(): void {
    const reverted = new Set(recordsOf(this.deps.records.show(this.deps.account), this.key).filter((r) => r.outcome === "reverted").map((r) => r.hash));
    this.lostOut = this.lostOut.filter((hash) => !reverted.has(hash));
  }

  /** A refusal because another send went first, read again with no answer: it isn't known to wait any more, so it only stopped. */
  private withoutAnotherPending(): Partial<PurchaseView> {
    const send = this.view.send;
    if (send?.kind !== "failed" || send.reason !== "rejected" || send.cause !== "another-pending") return {};
    return { send: { kind: "failed", reason: "rejected", steps: send.steps } };
  }

  /** The plan of the page's latest object: when a different one came while this was read, that one is read instead. */
  private async latestPlan(): Promise<Planned> {
    for (;;) {
      const purchase = this.purchase;
      // A throw leaves nothing known of what it needs: the checks offer to look again.
      const planned = await this.makePlan(purchase).catch((): Planned => ({ kind: "unknown", funds: UNKNOWN_FUNDS }));
      if (stringify(purchase) === stringify(this.purchase)) return planned;
    }
  }

  /**
   * Puts away a purchase the network lost, as last looked at: no page brings it up by itself any more, after a reload
   * either. Rejects when this browser couldn't keep that, so the screen doesn't say it did.
   */
  dismiss = async (): Promise<void> => {
    const { account, lock, records } = this.deps;
    if (this.view.replaceable) await lock(account, async () => dismissRecords(records, account, this.key));
  };

  /** Whether the sender will be able to read the account's records. */
  private readable(): boolean {
    try {
      this.deps.records.read(this.deps.account);
      return true;
    } catch {
      return false;
    }
  }

  /** Confirms what the review shows, with its fee as the ceiling, and starts sending. Answers whether it ended `done`. */
  confirm = (holds?: () => boolean): Promise<boolean> => this.confirmWith(this.walletNow(), undefined, undefined, holds);

  /**
   * `confirm`, held to `wallet`: the one the account had when it pressed, read by whoever pressed before reading anything
   * else. Null sends nothing. `reviewed`: the review on screen on that press. One read since, as when an order of ETH ends,
   * may cost more, so it isn't confirmed: it is there to be pressed itself. `onUpdated` tells that this is why nothing was sent.
   * `holds`: asked again up to the signature, what the page needs besides (the date of the listing a permission is for).
   */
  confirmWith = async (wallet: EthereumWallet | null, reviewed?: Review | null, onUpdated?: () => void, holds?: () => boolean): Promise<boolean> => {
    const plan = this.plan;
    // Read again, or being read: not one that was sent, or that ended, meanwhile.
    if (reviewed && this.view.send === null && (this.reading !== null || (plan !== null && plan.review !== reviewed))) onUpdated?.();
    if (!plan || this.view.busy || this.view.mustStayOpen) return false;
    if (reviewed !== undefined && plan.review !== reviewed) return false;
    // One review, one confirmation.
    this.plan = null;
    this.hashes.clear();
    this.steps = stepsOf(plan).map((step) => ({ step, state: "waiting" as const }));
    const intent = this.intentFor(plan, plan.approve);
    if (intent) {
      this.set({ recordMax: recordMaxOf(plan) });
      // Confirmed on the press and held to its wallet: not to the one there once the account's turn comes.
      const confirmed = this.confirmed(intent, wallet);
      await this.inTurn(() => this.send(confirmed, plan, holds));
    } else this.fail("rejected", null);
    return this.view.done !== null;
  };

  /**
   * Runs a purchase's sending as the account's only one, or the approval of the open offers again. A new offer's turn is its
   * dialog's, since it lasts until the offer is posted; what waits for nobody takes none.
   */
  private async inTurn(run: () => Promise<void>): Promise<void> {
    const { account, chainId, turn } = this.deps;
    const { purchase } = this;
    if ((purchase.kind === "offer" && purchase.price > 0n) || waitsForNobody(this.key)) return run();
    try {
      await turn(account, chainId, run);
    } catch (e) {
      // Refused before anything was sent. Whatever else fails here isn't.
      if (e instanceof TurnTakenError) {
        this.set({ waitsForAnother: { hash: null, earlierTransfer: false } });
        return this.fail("rejected", this.waitedCause());
      }
      if (!(e instanceof SendLockUnavailableError)) throw e;
      this.fail("rejected", null);
    }
  }

  /** After the fee moved: binds the new ceiling and sends the steps left. Answers whether it ended `done`. */
  confirmFee = (holds?: () => boolean): Promise<boolean> => this.confirmFeeWith(this.walletNow(), holds);

  /** `confirmFee`, held to `wallet`, as `confirmWith` is. */
  confirmFeeWith = async (wallet: EthereumWallet | null, holds?: () => boolean): Promise<boolean> => {
    const next = this.pendingFee;
    if (!next || this.view.busy || this.view.mustStayOpen) return false;
    const done = (step: SendStep) => this.steps.some((s) => s.step === step && s.state === "confirmed");
    // What was mined stays done: an approve that landed takes none, a reset that landed leaves the approve alone.
    const approve = done("approve") || next.approve === null ? null : done("reset") ? { ...next.approve, reset: false } : next.approve;
    const venue = handsRecord(next.venue) && done("approve") ? { ...next.venue, record: false } : next.venue;
    const intent = this.intentFor(next, approve, venue);
    if (intent) {
      this.pendingFee = null;
      this.set({ recordMax: recordMaxOf(next) });
      const confirmed = this.confirmed(intent, wallet);
      await this.inTurn(() => this.send(confirmed, next, holds));
    } else this.fail("rejected", null);
    return this.view.done !== null;
  };

  /** `intent` confirmed and held to `wallet` (`holdWallet`): only that wallet, on that sign-in, sends it; with none, nothing does. */
  private confirmed(intent: EthereumPurchaseIntent, wallet: EthereumWallet | null): ConfirmedIntent<EthereumPurchaseIntent> {
    const confirmed = confirmIntent(intent);
    holdWallet(confirmed, wallet);
    return confirmed;
  }

  /** The account's wallet here, read on a press that hands no wallet of its own. */
  private walletNow(): EthereumWallet | null {
    return ethereumWalletNow(this.deps.account.toLowerCase());
  }

  private intentFor(plan: Plan, approve: Plan["approve"], venue = plan.venue): EthereumPurchaseIntent | null {
    const intent: EthereumPurchaseIntent = {
      kind: "ethereumPurchase",
      account: this.deps.account.toLowerCase(),
      chainId: this.deps.chainId,
      venue,
      approve,
      fee: { maxFeePerGas: plan.terms.maxFeePerGas, maxPriorityFeePerGas: plan.terms.maxPriorityFeePerGas, gas: { approve: approve || handsRecord(venue) ? plan.gas.approve : null, buy: plan.gas.buy } },
      clock: plan.clock,
    };
    try {
      checkEthereumPurchaseIntent(intent, this.deps.chainId, this.deps.now());
      return intent;
    } catch {
      return null;
    }
  }

  /** The price to show: the quote for one in USD, whose cap is what it may take, an offer's own MANA, else what the venue takes. */
  private priceOf(purchase: EthereumPurchase, venue: EthereumVenue): bigint {
    if (venue.kind === "offer") return venue.price;
    if (venue.kind === "cancel") return venue.trade.sent[0]?.value ?? 0n;
    if (venue.kind === "transfer" || venue.kind === "action") return 0n;
    const amount = venueManaAmount(venue);
    return isUsdPegged(venue) && purchase.kind === "trade" ? (purchase.manaQuote ?? amount) : amount;
  }

  /**
   * The price to show for what was bought, when its record kept none: an Estate's order says it before its fingerprint is
   * read. Undefined when only the records are known.
   */
  private askedPrice(): bigint | undefined {
    if (this.purchase.kind === "kept") return undefined;
    const venue = venueOf(this.purchase, this.deps.account, this.deps.chainId);
    if (venue) return this.priceOf(this.purchase, venue);
    return this.purchase.kind === "legacy" && /^\d+$/.test(this.purchase.order.price) ? BigInt(this.purchase.order.price) : 0n;
  }

  /** The head, no older than the account's last mined step; null when no node answers one. */
  private head(): Promise<bigint | null> {
    const { account, chainId, records, sleep } = this.deps;
    return headAtLeast(chainId, () => saleFloor(this.purchase.kind, chainId, minedFloor(records.show(account), chainId)), sleep);
  }

  /** The account's records, with what the chain says of the unresolved ones read again and kept. A failed read keeps them. */
  private async resolved(): Promise<readonly SendRecord[]> {
    const kept = this.deps.records.show(this.deps.account);
    return this.settled().catch(() => kept);
  }

  /** `resolved`, throwing when the read fails. */
  private async settled(): Promise<readonly SendRecord[]> {
    const { account, chainId, now, records } = this.deps;
    const kept = records.show(account);
    const all = await resolveRecords(chainId, account, kept, now());
    if (all !== kept) await this.keep(all.filter((r, i) => r !== kept[i]));
    return all;
  }

  /**
   * Another send of the same token that goes before this one (`rivalIn`). What the chain says of the records is kept, so the
   * fee to outbid is of the same ones. A read that fails is made once more, and then throws.
   */
  private async rival(): Promise<{ hash: Hex; earlierTransfer: boolean } | null> {
    if (this.othersLost().length === 0) return null;
    const { account, chainId, now } = this.deps;
    return rivalIn(chainId, account, await this.settled().catch(() => this.settled()), this.key, now());
  }

  /** The step of another purchase that goes before this one's, or that may be reaching the network; null when none does. */
  private async behindAnother(): Promise<{ hash: Hex; earlierTransfer: boolean } | null> {
    const { account, chainId, now, records } = this.deps;
    const another = (of: readonly SendRecord[]) => of.some((r) => unresolved(r) && r.purchase !== this.key);
    if (!another(records.show(account))) return null;
    const all = await this.resolved();
    if (!another(all)) return null;
    const found = await nonceFor(chainId, account, all, this.key, now());
    if (found.kind === "behind") return { hash: found.hash, earlierTransfer: found.earlierTransfer };
    return found.kind === "reaching" ? { hash: found.hash, earlierTransfer: false } : null;
  }

  /** The account's ETH now, after what its mined steps paid; null when it can't be read. */
  private async ethNow(): Promise<bigint | null> {
    const { chainId, account, sleep } = this.deps;
    try {
      const block = await this.head();
      return block === null ? null : await onceBlockIsThere(() => balanceAt(chainId, account, block), sleep);
    } catch {
      return null;
    }
  }

  /** Who the account's transfers of this token that aren't settled are for, this one's own included, the newest first. */
  private stillOut(): readonly string[] {
    const { purchase, deps } = this;
    if (purchase.kind !== "transfer") return [];
    const open = transfersOf(deps.records.show(deps.account), deps.chainId, purchase.contractAddress, purchase.tokenId).filter(({ record }) => unresolved(record));
    return [...new Set(open.reverse().map(({ to }) => to))];
  }

  /** The account's other sends of this token still unresolved, transfers and acceptances: what is sent now would take their place. */
  private othersLost(): SendRecord[] {
    return this.deps.records.show(this.deps.account).filter((r) => unresolved(r) && rivals(r.purchase, this.key));
  }

  /**
   * Whether an offer's acceptance takes the place of another send of the token. A transfer says who those are for
   * (`stillOut`). `at`: only if that fee is enough to; one lost since it was read asks for a new fee first.
   */
  private replacesAnother(at?: FeeTerms): boolean {
    if (this.purchase.kind !== "action" || this.othersLost().length === 0) return false;
    const floor = feeFloor(this.othersLost());
    return !at || floor === null || (at.maxPriorityFeePerGas >= floor.maxPriorityFeePerGas && at.maxFeePerGas >= floor.maxFeePerGas);
  }

  /** Today's fee, or more where this takes the place of another lost send of the token (`feeFloor`). */
  private async feeTerms(): Promise<FeeTerms> {
    const terms = await quoteFeeTerms(this.deps.chainId);
    const floor = feeFloor(this.othersLost());
    if (!floor) return terms;
    const maxPriorityFeePerGas = maxOf(terms.maxPriorityFeePerGas, floor.maxPriorityFeePerGas);
    return { ...terms, maxPriorityFeePerGas, maxFeePerGas: maxOf(2n * terms.baseFeePerGas + maxPriorityFeePerGas, floor.maxFeePerGas) };
  }

  /** What this LAND's own rent records say (C5). */
  private rentFacts(): RentFacts {
    return this.purchase.kind === "rent" ? rentFactsOf(this.deps.records.show(this.deps.account), this.key) : {};
  }

  /** Who a transfer is for; null for anything else. */
  private recipient(): string | null {
    return this.purchase.kind === "transfer" ? this.purchase.to.toLowerCase() : null;
  }

  /** Who has a transfer's token now; null when it can't be read. */
  private async ownerNow(): Promise<string | null> {
    if (this.purchase.kind !== "transfer") return null;
    const block = await this.head().catch(() => null);
    return block === null ? null : this.ownerAt(block);
  }

  /** Who has a transfer's token at `block`; null when it can't be read. */
  private async ownerAt(block: bigint): Promise<string | null> {
    const { purchase, deps } = this;
    if (purchase.kind !== "transfer") return null;
    try {
      const owner = await onceBlockIsThere(() => callAt(deps.chainId, block, { address: purchase.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(purchase.tokenId)] }), deps.sleep);
      return (owner as string).toLowerCase();
    } catch {
      return null;
    }
  }

  /**
   * Where a token the account doesn't have any more went, as far as its transfers tell: this one's recipient when they have
   * it, or whoever has it when another of the account's transfers was for them, or else who the last one that went through a
   * moment ago was for, whoever has it since. Null when none of that holds.
   */
  private async whereItWent(): Promise<string | null> {
    const { purchase, deps } = this;
    if (purchase.kind !== "transfer") return null;
    // One that was lost may have arrived since, and its recipient may have passed the token on already.
    const all = await this.resolved();
    const owner = await this.ownerNow();
    if (owner === null || owner === deps.account.toLowerCase()) return null;
    if (owner === this.recipient()) return owner;
    // A NAME's record that went to somebody took the NAME nowhere.
    const sent = transfersOf(all, deps.chainId, purchase.contractAddress, purchase.tokenId).filter(({ record }) => record.step === "buy");
    if (sent.some(({ record, to }) => to === owner && (unresolved(record) || record.outcome === "success"))) return owner;
    const arrived = sent.filter(({ record }) => record.outcome === "success" && deps.now() - (record.settledAt ?? record.sentAt) < SETTLED_RECENT_MS);
    return arrived.at(-1)?.to ?? null;
  }

  /** Reads what `purchase` needs: the one object given, as the page may pass a newer one meanwhile. */
  private async makePlan(purchase: EthereumPurchase, tries = REVIEW_TRIES): Promise<Planned> {
    const { chainId, account } = this.deps;
    const another = waitsForNobody(this.key) ? await this.rival() : await this.behindAnother();
    if (another !== null) return { kind: "behind", another: another.hash, earlierTransfer: another.earlierTransfer, funds: UNKNOWN_FUNDS };
    const asked = venueOf(purchase, account, chainId);
    const unknown = (needed: bigint) => ({ kind: "unknown" as const, funds: { mana: { needed, balance: null }, eth: null } });
    if (!asked) return unknown(0n);
    // A token is never given to one of Decentraland's contracts, or a wearable's: its intent would be refused once confirmed.
    if (asked.kind === "transfer" && isRefusedContract(asked.to)) return { kind: "ended", cause: "decentraland-contract", funds: unknown(0n).funds };
    const needed = venueManaAmount(asked);
    const spender = venueContract({ venue: asked });
    const block = await this.head().catch(() => null);
    if (block === null) return unknown(needed);
    // Who gets something of this purchase other than the account: a transfer's recipient, a rent's operator.
    const elsewhere = asked.kind === "transfer" ? asked.to : asked.kind === "rent" && asked.operator !== account.toLowerCase() ? asked.operator : null;
    const mana = ethereumMana(chainId);
    const { now, sleep } = this.deps;
    const device = now();
    const usedName = asked.kind === "legacy" ? { contract: asked.nft, tokenId: asked.tokenId } : asked.kind === "trade" ? asked.nft : null;
    const [manaBalance, ethBalance, allowance, terms, state, code, onPolygon, recorded] = await Promise.all([
      onceBlockIsThere(() => callAt(chainId, block, { address: mana, abi: ERC20_ABI, functionName: "balanceOf", args: [account] }), sleep).then((v) => v as bigint).catch(() => null),
      onceBlockIsThere(() => balanceAt(chainId, account, block), sleep).catch(() => null),
      onceBlockIsThere(() => callAt(chainId, block, { address: mana, abi: ERC20_ABI, functionName: "allowance", args: [account, spender] }), sleep).then((v) => v as bigint).catch(() => null),
      this.feeTerms().catch(() => null),
      venueState(asked, account, chainId, block, sleep, this.rentFacts()),
      elsewhere !== null ? onceBlockIsThere(() => codeAt(chainId, elsewhere, block), sleep).catch(() => null) : "0x",
      elsewhere !== null ? isContractOnOtherChain(chainId, elsewhere) : false,
      usedName?.contract === landNetwork(chainId).nameRegistrar.toLowerCase() ? recordIsWith(usedName.contract, usedName.tokenId, account, chainId, block, sleep) : true,
    ]);
    // A sale read before a block seen meanwhile is read again, whole, at a newer one.
    const older = () => !readsStand(asked.kind, chainId, block);
    const atNewer = () => (tries > 1 ? this.makePlan(purchase, tries - 1) : unknown(needed));
    if (state.kind === "live" && older()) return atNewer();
    // One that can't be read is counted: what is confirmed then covers it.
    const record = recorded !== true;
    // A NAME's record that its recipient already has takes no step: an earlier try may have handed it over.
    // An order is bought as this review found it: every step has to find that one still.
    const venue =
      handsRecord(asked) && state.kind === "live" && state.given ? { ...asked, record: false } : asked.kind === "legacy" && state.kind === "live" && state.order ? { ...asked, order: state.order } : asked;
    // An offer takes its own MANA, not the open ones': they are promises the account may not cover all at once.
    const manaNeed = { needed: venue.kind === "offer" ? venue.price : needed, balance: manaBalance };
    const noFee = { mana: manaNeed, eth: null };
    const nothing = { kind: "done" as const, funds: { mana: manaNeed, eth: { likelyFee: 0n, maxFee: 0n, balance: ethBalance } } };
    if (state.kind === "over") return nothing;
    if (state.kind === "ended") return { kind: "ended", cause: pairedCause(state.cause, venue), funds: noFee };
    const unread = { kind: "unknown" as const, funds: noFee };
    // An Estate with more parcels than one transaction can check: refused before anything is paid, its approval included.
    if (venue.kind === "rent" && venue.parcels > RENT_PARCELS_CEILING) return { kind: "ended", cause: "too-large", funds: noFee };
    if (state.kind === "unknown" || allowance === null || code === null) return unread;
    // A price in USD is held to its cap by the allowance alone, so it has to be exactly that; any other price takes its own
    // amount, whatever is allowed. An allowance already set is reset to zero first: Ethereum's MANA won't change one
    // nonzero amount to another.
    const covered = isUsdPegged(venue) ? allowance === needed : allowance >= needed;
    if (covered && !hasCall(venue)) return nothing;
    // Only what has something to send needs the fee.
    if (terms === null) return unread;
    if (pastItsTip(venue, terms)) return { kind: "ended", cause: "too-many-tries", funds: noFee };
    const approve = covered ? null : { token: mana, spender, amount: needed, reset: allowance > 0n };
    const draft = { kind: "ethereumPurchase" as const, account, chainId, venue, approve, fee: { maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, gas: { approve: null, buy: 1n } }, clock: null };
    let approveEstimate: bigint | null = null;
    let buyEstimate: bigint;
    let at: SendStep = "buy";
    try {
      const estimate = (step: SendStep) => ((at = step), onceBlockIsThere(() => estimateGasAt(chainId, { from: account, ...stepCall(draft, step)! }, block), sleep));
      const [first] = stepsOf(draft);
      if (first && first !== "buy") approveEstimate = await estimate(first);
      // The purchase can't be tried before its approve. A NAME can go before its record: neither needs the other.
      buyEstimate = approve ? ceilingFor(venue) : await estimate("buy");
    } catch (e) {
      // Only the NAME's own transfer asks its recipient anything, not its record's.
      const again = await (at === "buy" ? whyItFailed(e, venue, account, chainId, block, sleep, this.rentFacts()) : venueState(venue, account, chainId, block, sleep, this.rentFacts()));
      if (again.kind === "over") return nothing;
      return again.kind === "ended" ? { kind: "ended", cause: pairedCause(again.cause, venue), funds: noFee } : unread;
    }
    // The estimates may have taken long: from here to the review nothing is waited for.
    if (older()) return atNewer();
    const gas = stepGas(approveEstimate, buyEstimate, approve);
    if (venue.kind === "rent") {
      // A bound on what the intent may carry, not the gas sent: only an estimate above it stops the rent.
      const cap = rentGasCeiling(venue.parcels);
      // An Estate whose parcels take more checking than the cap allows: one of its size can't be rented from here.
      if (!approve && buyEstimate > cap) return { kind: "ended", cause: venue.parcels > 0n ? "too-large" : null, funds: noFee };
      gas.buy = minOf(gas.buy, cap);
    }
    if (venue.kind === "transfer") {
      const buy = transferGas(buyEstimate);
      if (buy === null) return { kind: "ended", cause: "cannot-receive", funds: noFee };
      gas.buy = buy;
    }
    if (venue.kind === "action") {
      // The guard holds it to its own ceiling: past it, it isn't the call that was measured.
      const ceiling = actionGasCeiling(venue.action);
      if (buyEstimate > ceiling) return { kind: "ended", cause: null, funds: noFee };
      gas.buy = minOf(gas.buy, ceiling);
    }
    const { likely, max } = withRecordFee(stepFees(gas, approveEstimate, buyEstimate, approve, terms), record, terms);
    const price = this.priceOf(purchase, venue);
    const steps: ShopEthereumStep[] = [...(gas.approve !== null ? [screenStep(purchase, "approve")] : []), ...(hasCall(venue) ? [screenStep(purchase, "buy")] : []), ...(record ? ["take-record" as const] : [])];
    const shared = venue.kind === "trade" && venue.marketplace === latestOffChainMarketplace(chainId).address.toLowerCase();
    const allowanceLeft = !shared ? null : approve || isUsdPegged(venue) ? 0n : allowance - needed;
    const transfer = venue.kind === "transfer" ? { transfer: { to: venue.to, contract: isContractCode(code), onPolygon: code === "0x" ? onPolygon : false, earlier: [...new Set(transfersOf(this.othersLost(), chainId, venue.contract, venue.tokenId.toString()).filter(({ record }) => record.step === "buy").reverse().map((lost) => lost.to))], acceptances: new Set(this.othersLost().filter((r) => transferredToken(r.purchase) === null).map((r) => r.purchase)).size } } : {};
    const rent = venue.kind === "rent" ? { rent: { operator: venue.operator, days: Number(venue.days), contract: isContractCode(code), onPolygon: code === "0x" ? onPolygon : false } } : {};
    const review: Review = { spender: spenderLabel(purchase), price, approve: approve ? approve.amount : null, fee: { likely, max }, steps, allowanceLeft, ...transfer, ...rent, ...(this.replacesAnother() ? { replaces: true as const } : {}) };
    return {
      kind: "plan",
      plan: { venue, approve, gas, terms, review, record, ethBalance, clock: state.time === undefined ? null : { chain: state.time, device } },
      funds: { mana: manaNeed, eth: { likelyFee: likely, maxFee: max, balance: ethBalance } },
    };
  }

  /**
   * The steps as the screens show them: a reset and its approve are one approve step, on its way from the reset's
   * broadcast until the approve is mined (a reset that landed with nothing sent after it is waiting), at their two fees.
   * `cleared`: the reset landed and no approve has replaced what it took away. `goesOn`: the steps left are still being sent.
   * `lost`: the try the network lost, whose steps that were sent and never landed count as not sent.
   */
  private screenSteps(goesOn = this.view.mustStayOpen, lost = false): ShopEthereumSentStep[] {
    const at = (s: Step): ShopEthereumSentStep["state"] => (lost && s.state === "sent" ? "waiting" : s.state);
    const reset = this.steps.find((s) => s.step === "reset");
    const shown: ShopEthereumSentStep[] = [];
    for (const s of this.steps) {
      if (s.step === "reset") continue;
      if (s.step === "approve" && reset) {
        const fees = [reset.fee, s.fee].filter((fee): fee is bigint => fee !== undefined);
        const resetAt = at(reset);
        const state: ShopEthereumSentStep["state"] =
          at(s) !== "waiting" ? at(s) : resetAt === "failed" ? "failed" : resetAt === "sent" || (resetAt === "confirmed" && goesOn) ? "sent" : "waiting";
        const cleared = resetAt === "confirmed" && (state === "waiting" || state === "failed");
        shown.push({ step: "approve", state, ...(fees.length > 0 ? { fee: fees.reduce((a, b) => a + b, 0n) } : {}), ...(cleared ? { cleared } : {}) });
        continue;
      }
      shown.push({ step: screenStep(this.purchase, s.step), state: at(s), ...(s.fee !== undefined ? { fee: s.fee } : {}) });
    }
    if (this.view.recordMax !== null) shown.push({ step: "take-record", state: "waiting" });
    return shown;
  }

  /** The steps this store sends itself: the ENS record of a used NAME bought here is taken over by another action. */
  private sentSteps(): ShopEthereumSentStep[] {
    const steps = this.screenSteps();
    return this.view.recordMax === null ? steps : steps.filter(({ step }) => step !== "take-record");
  }

  private fail(reason: "rejected" | "reverted" | "dropped", cause: ShopEthereumRefusal | null): void {
    const steps = this.screenSteps(false);
    this.set({
      send: reason === "rejected" ? { kind: "failed", reason, ...(cause ? { cause } : {}), steps } : { kind: "failed", reason, steps },
      stillOut: reason === "rejected" ? this.stillOut() : [],
      mustStayOpen: false,
      busy: false,
    });
  }

  /**
   * A step wasn't sent. A transfer says where the token went, when that is this account's doing: to its own recipient, it is
   * done. `known`: what `halfway` just read, so it isn't read again.
   */
  private async refused(cause: ShopEthereumRefusal | null, known?: Halfway): Promise<void> {
    const wentTo = await this.whereItWent();
    const halfway = known ?? (await this.halfway());
    // Where it went is known, to this transfer's recipient or by an earlier one: nothing is waited for any more.
    this.set({ wentTo, ...halfway, ...(wentTo !== null ? { waitsForAnother: null } : {}) });
    if (wentTo !== null && wentTo === this.recipient()) return this.set({ send: null, done: { kind: "transferred", steps: [] }, mustStayOpen: false, busy: false });
    this.fail("rejected", halfway.stillHeld === false ? "moved" : wentTo !== null && cause === "another-pending" ? null : cause);
  }

  /**
   * A step refused after a lost try was read again: a step that try had out may have landed since and be the reason (the
   * NAME it registered is now taken), so its records say how the purchase ended first.
   */
  private async refusedUnlessLanded(mine: () => boolean, cause: ShopEthereumRefusal | null): Promise<void> {
    if (await this.lostLanded()) return this.leaveToRecords(mine, () => this.refused(cause), () => this.lostShown());
    return this.refused(cause);
  }

  /** Whether `hash` is a step of this purchase, from this tab or another. */
  private isOwnStep(hash: Hex): boolean {
    return this.deps.records.show(this.deps.account).some((r) => r.hash === hash && r.purchase === this.key);
  }

  /** Another purchase's step goes before this one's, or may be reaching the network: nothing more is sent until it is settled. */
  private behind({ hash, earlierTransfer }: { hash: Hex | null; earlierTransfer: boolean }): Promise<void> {
    this.set({ waitsForAnother: { hash, earlierTransfer } });
    return this.refused(this.waitedCause());
  }

  /**
   * Why a step that waits for another send wasn't sent, as a transfer says it: the screen it stops on may follow a step that
   * went (a NAME's record), and says why the rest didn't. Other purchases keep their own words.
   */
  private waitedCause(): ShopEthereumRefusal | null {
    return this.purchase.kind === "transfer" ? "another-pending" : null;
  }

  /**
   * A NAME whose record the account gave and whose own step didn't go through: whether the account still has it, and whether
   * the recipient still controls its record, each null when it can't be read. Both null for anything else. The record went in
   * this try, or before it: a NAME's try with no record step of its own was confirmed with its record the recipient's already.
   * Both are read at one block: read at two, they can say what was so at neither, and what a new try takes with it.
   */
  private async halfway(): Promise<Halfway> {
    const { purchase, deps } = this;
    const went = (step: SendStep) => this.steps.some((s) => s.step === step && s.state === "confirmed");
    const venue = venueOf(purchase, deps.account, deps.chainId);
    const oneStep = venue !== null && handsRecord(venue) && this.steps.length > 0 && !this.steps.some((s) => s.step === "approve");
    if (purchase.kind !== "transfer" || !(went("approve") || oneStep) || went("buy")) return { stillHeld: null, stillGiven: null, halfway: false };
    const block = await this.head().catch(() => null);
    if (block === null) return { stillHeld: null, stillGiven: null, halfway: true };
    const owner = await this.ownerAt(block);
    const stillGiven = await recordIsWith(purchase.contractAddress, BigInt(purchase.tokenId), purchase.to, deps.chainId, block, deps.sleep);
    return { stillHeld: owner === null ? null : owner === deps.account.toLowerCase(), stillGiven, halfway: true };
  }

  private async send(intent: ConfirmedIntent<EthereumPurchaseIntent>, plan: Plan, holds: () => boolean = () => true): Promise<void> {
    const provider = this.deps.provider();
    if (!provider) return this.fail("rejected", null);
    const mine = this.take();
    const wallet = intentProvider(provider, intent, () => !this.ended && this.deps.signedIn() && holds());
    this.set({ busy: true, mustStayOpen: true, review: null, replaceable: false, sentHere: true, send: { kind: "sending", steps: this.screenSteps() } });
    let another = false;
    for (const step of stepsOf(intent)) {
      const current = this.steps.find((s) => s.step === step)!;
      if (current.state === "confirmed") continue;
      const tx = await this.stepTransaction(intent, plan, step);
      if (tx.kind === "behind") return this.behind(tx);
      if (tx.kind === "moved") return this.moved(intent, tx.plan);
      if (tx.kind === "failed") return this.refusedUnlessLanded(mine, tx.cause);
      let hash: Hex;
      try {
        hash = (await wallet.request({ method: "eth_sendTransaction", params: [sendRequestParams(tx.request)] })) as Hex;
      } catch (e) {
        // A step of this purchase is on its way from before, or from another tab. This one sent nothing.
        if (e instanceof SendRefusedError && e.reason === "pending") return this.leaveToRecords(mine, () => this.fail("rejected", null));
        if (e instanceof SendRefusedError && e.reason === "fee") {
          // Read again, this step's gas too: what was refused may be what it takes now, or the tip it has to offer.
          const again = await this.stepTransaction(intent, plan, step, true);
          if (again.kind === "behind") return this.behind(again);
          if (again.kind === "failed") return this.refusedUnlessLanded(mine, again.cause);
          return this.moved(intent, again.kind === "moved" ? again.plan : null);
        }
        if (e instanceof SendRefusedError && e.reason === "storage") this.set({ historyBlocked: true });
        if (e instanceof SendRefusedError && e.reason === "behind") return this.behind({ hash: e.another, earlierTransfer: e.earlierTransfer });
        return this.refusedUnlessLanded(mine, e instanceof SendRefusedError ? e.cause : null);
      }
      // So that a reload shows the price that was confirmed, whatever it would be quoted at then.
      if (step === "buy") void this.locked((records) => notePrice(records, this.deps.account, hash, plan.review.price));
      current.state = "sent";
      current.hash = hash;
      this.hashes.add(hash);
      this.set({ busy: false, txUrlHash: hash, send: { kind: "sending", steps: this.screenSteps() } });
      const outcome = await this.watch(hash, mine, true);
      if (outcome.kind === "stale") return;
      if (outcome.kind === "records") return this.leaveToRecords(mine, () => this.lostSight());
      current.state = outcome.kind === "success" ? "confirmed" : "failed";
      if (outcome.fee !== null) current.fee = outcome.fee;
      another = outcome.another === true;
      if (outcome.kind === "reverted") {
        this.set(await this.halfway());
        return this.fail("reverted", null);
      }
      this.set({ send: { kind: "sending", steps: this.screenSteps() } });
    }
    await this.complete(plan, another);
  }

  /**
   * Nothing more is sent from this run, so its dialog can close: the records say where the purchase stands, else
   * `otherwise`. `shown`: what to do once they said it.
   */
  private async leaveToRecords(mine: () => boolean, otherwise: () => void | Promise<void>, shown?: () => void): Promise<void> {
    this.set({ mustStayOpen: false });
    if (!(await this.fromRecords(mine))) return otherwise();
    shown?.();
    if (mine()) this.set({ busy: false });
  }

  /** A step was sent and no record tells what became of it: it may still go through. */
  private unsure(): void {
    this.set({ send: { kind: "unconfirmed" }, review: null, replaceable: false, mustStayOpen: false, busy: false });
  }

  /** No record tells what became of what was sent: an approval, a permission, a transfer or a mined removal shows on the chain, so that is read; anything else is `unsure`. */
  private lostSight(): void | Promise<void> {
    const { purchase } = this;
    const shows = purchase.kind === "offer" || purchase.kind === "transfer" || (purchase.kind === "action" && actionAgain(purchase.action)) || recordsOf(this.deps.records.show(this.deps.account), this.key).some(minedUnsaid);
    return shows ? this.readAfter([]) : this.unsure();
  }

  /** Once an approval ended: what the chain allows now is what counts, whatever was sent. */
  private async readAfter(sent: Done["steps"]): Promise<void> {
    this.set({ send: null, mustStayOpen: false, busy: false });
    await this.read(sent);
  }

  private async complete(plan: Plan, another: boolean): Promise<void> {
    const done = this.sentSteps().map((s) => ({ ...s, state: "confirmed" as const }));
    if (this.purchase.kind === "offer") return this.readAfter(done);
    const kind = doneKindOf(this.purchase);
    if (kind) return this.set({ send: null, done: { kind, steps: done, ...(another ? { another: true as const } : {}) }, mustStayOpen: false, busy: false });
    this.set({
      send: { kind: "complete", item: this.purchase.item, price: plan.review.price, steps: done as never },
      mustStayOpen: false,
      busy: false,
    });
  }

  /**
   * The step's transaction at today's fee, never above what was confirmed, or `moved` when what was confirmed is no longer
   * enough: its gas, a fee that would leave it waiting within two blocks, or less than the lost tries it takes the place
   * of offered (`feeFloor`). A step is estimated once the one before it landed; one taken at its confirmed gas is estimated
   * `again` only after a send of it was refused for its fee. `failed`: it would fail, or it is a transfer whose lost tries
   * can't be outbid (`too-many-tries`), which ends before any fee is offered for it.
   */
  private async stepTransaction(
    intent: EthereumPurchaseIntent,
    plan: Plan,
    step: SendStep,
    again = false,
  ): Promise<
    | { kind: "send"; request: Parameters<typeof sendRequestParams>[0] }
    | { kind: "moved"; plan: Plan }
    | { kind: "failed"; cause: ShopEthereumRefusal | null }
    | { kind: "behind"; hash: Hex; earlierTransfer: boolean }
  > {
    const { chainId, account } = this.deps;
    // Another send of this token that may still go through is waited for, not outbid: only one the
    // network lost at the nonce this would take can be (`nonceFor`), and the sender refuses the rest whatever the fee.
    if (this.othersLost().length > 0) {
      const another = await this.behindAnother().catch(() => null);
      // This purchase's own step, sent from another tab, is not another one: the sender answers for it (`pending`), and the
      // records follow it.
      if (another !== null && !this.isOwnStep(another.hash)) return { kind: "behind", ...another };
    }
    let terms: FeeTerms;
    let gas: bigint;
    // A NAME's own transfer, estimated again with its record step: null when it isn't.
    let nameGas: bigint | null = null;
    const { to, data } = stepCall(intent, step)!;
    const ceiling = step === "buy" ? intent.fee.gas.buy : intent.fee.gas.approve!;
    try {
      terms = await this.feeTerms();
      if (pastItsTip(intent.venue, terms)) return { kind: "failed", cause: "too-many-tries" };
      if (again || (step === "buy" && intent.approve !== null) || (step === "approve" && intent.approve?.reset)) {
        // The step before it has landed, or this one was refused for its gas: it can be estimated now, and must fit what was confirmed for it.
        const block = await this.head();
        if (block === null) return { kind: "failed", cause: null };
        const estimate = await onceBlockIsThere(() => estimateGasAt(chainId, { from: account, to, data }, block), this.deps.sleep);
        if (step === "buy" && intent.venue.kind === "action") {
          const cap = actionGasCeiling(intent.venue.action);
          if (estimate > cap) return { kind: "failed", cause: null };
          gas = minOf(withMargin(estimate), cap);
        } else if (step === "buy" && intent.venue.kind === "rent") {
          // A rent's cap is a bound, not the gas it takes: its margin stops at the cap, and only an estimate past it stops the
          // rent. The authorization already made stays. Under the cap and past the gas confirmed, it is a new fee (below).
          const cap = rentGasCeiling(intent.venue.parcels);
          if (estimate > cap) return { kind: "failed", cause: intent.venue.parcels > 0n ? "too-large" : null };
          gas = minOf(withMargin(estimate), cap);
        } else {
          const fits = intent.venue.kind === "transfer" && step === "buy" ? transferGas(estimate) : withMargin(estimate);
          if (fits === null) return { kind: "failed", cause: "cannot-receive" };
          gas = fits;
        }
        // The sender refuses a NAME's record step for its fee when the NAME's own transfer no longer fits what was confirmed
        // for it: the record doesn't go without it. That transfer is estimated again too, under a transfer's own rule.
        if (again && step !== "buy" && handsRecord(intent.venue)) {
          const name = stepCall(intent, "buy")!;
          nameGas = transferGas(await onceBlockIsThere(() => estimateGasAt(chainId, { from: account, to: name.to, data: name.data }, block), this.deps.sleep));
          if (nameGas === null) return { kind: "failed", cause: "cannot-receive" };
        }
      } else gas = ceiling;
    } catch (e) {
      const block = await this.head().catch(() => null);
      const state = block === null ? null : await whyItFailed(e, intent.venue, account, chainId, block, this.deps.sleep, this.rentFacts());
      return { kind: "failed", cause: state?.kind === "ended" ? pairedCause(state.cause, intent.venue) : null };
    }
    const { maxFeePerGas: most, maxPriorityFeePerGas: mostTip } = intent.fee;
    const tip = minOf(terms.maxPriorityFeePerGas, mostTip);
    // The lost tries it takes the place of: a node that still has one takes this only if it offers more than they did.
    const floor = feeFloor(this.othersLost());
    const belowFloor = floor !== null && (floor.maxPriorityFeePerGas > mostTip || floor.maxFeePerGas > most);
    const nameMoved = nameGas !== null && nameGas > intent.fee.gas.buy;
    if (gas > ceiling || nameMoved || belowFloor || inTwoBlocks(terms.baseFeePerGas) + tip > most) {
      // The steps before it may have been paid since the review, and the new fee is held against what is left.
      const ethBalance = (await this.ethNow()) ?? plan.ethBalance;
      const buy = step === "buy" ? gas : maxOf(nameGas ?? 0n, plan.gas.buy);
      return { kind: "moved", plan: { ...plan, terms, ethBalance, gas: { approve: step === "buy" ? plan.gas.approve : maxOf(gas, plan.gas.approve ?? 0n), buy } } };
    }
    return { kind: "send", request: { chainId, from: account.toLowerCase(), to, data, value: 0n, gas, maxFeePerGas: minOf(terms.maxFeePerGas, most), maxPriorityFeePerGas: tip } };
  }

  /**
   * The fee moved for what is left (`next`; null when it didn't, and the step can't go for a reason not known). A NAME left
   * halfway that can't go whatever fee is confirmed says why instead, with no new fee to confirm: it left the account, as
   * `refused` says it, or its record left the recipient.
   */
  private async moved(intent: EthereumPurchaseIntent, next: Plan | null): Promise<void> {
    const halfway = await this.halfway();
    if (halfway.stillHeld === false) return this.refused("moved", halfway);
    this.set(halfway);
    if (controlLeft(halfway)) return this.fail("rejected", "record-moved");
    return next ? this.feeMoved(intent, next) : this.fail("rejected", null);
  }

  private feeMoved(intent: EthereumPurchaseIntent, next: Plan): void {
    const left = this.steps.filter((s) => s.state !== "confirmed");
    const gasOf = (s: Step, gas: Plan["gas"] | EthereumPurchaseIntent["fee"]["gas"]) => (s.step === "buy" ? gas.buy : (gas.approve ?? 0n));
    const confirmedMax = left.reduce((sum, s) => sum + gasOf(s, intent.fee.gas), 0n) * intent.fee.maxFeePerGas + (this.view.recordMax ?? 0n);
    const nextGas = left.reduce((sum, s) => sum + gasOf(s, next.gas), 0n);
    const fee = withRecordFee({ likely: nextGas * (next.terms.baseFeePerGas + next.terms.maxPriorityFeePerGas), max: nextGas * next.terms.maxFeePerGas }, next.record, next.terms);
    this.pendingFee = next;
    const steps = this.screenSteps(false).map((s) => ({ ...s, state: s.state === "confirmed" ? ("confirmed" as const) : ("waiting" as const) }));
    this.set({
      send: { kind: "fee-moved", steps, confirmedMax, fee, ethBalance: next.ethBalance ?? 0n, ...(this.replacesAnother(next.terms) ? { replaces: true as const } : {}) },
      stillOut: this.stillOut(),
      mustStayOpen: false,
      busy: false,
    });
  }

  /**
   * Watches a sent step to its receipt. The records sharing its nonce are watched with it: when another of them is mined,
   * this one never will be, and the records tell what that means for the purchase. They tell it too once the unconfirmed
   * window ends, or (`orLost`) once the network turns out not to know the step.
   */
  private async watch(hash: Hex, mine: () => boolean, orLost: boolean): Promise<Watched> {
    const { account, chainId, now, records, sleep } = this.deps;
    const started = now();
    let looked = started;
    for (;;) {
      if (!mine()) return { kind: "stale" };
      const all = records.show(account);
      const own = all.find((r) => r.hash === hash);
      // No longer kept, or settled meanwhile: another tab's send reads the account's records again too.
      if (!own) return { kind: "records" };
      if (own.outcome === "success" || own.outcome === "reverted") return watched(own);
      if (!unresolved(own)) return { kind: "records" };
      const group = all.filter((r) => onChain(r, chainId) && r.nonce === own.nonce && unresolved(r));
      // A failed read is no answer: keep watching.
      const receipts = await Promise.all(group.map((r) => receiptOf(chainId, r.hash).catch(() => null)));
      const at = receipts.findIndex((receipt) => receipt !== null);
      if (at >= 0) {
        const receipt = receipts[at]!;
        const taken = group[at]!;
        const mined = minedRecord(taken, receipt, account, now());
        await this.keep(group.map((r) => (r === taken ? mined : droppedRecord(r, now()))));
        return taken === own ? watched(mined) : { kind: "records" };
      }
      if (now() - started >= UNCONFIRMED_AFTER_MS) return { kind: "records" };
      if (orLost && now() - own.sentAt >= LOST_AFTER_MS && now() - looked >= LOST_CHECK_MS) {
        looked = now();
        if (await this.isLost(own)) return { kind: "records" };
      }
      await sleep(RECEIPT_POLL_MS);
    }
  }

  /** Whether the network doesn't know `record` and won't any more. A failed read proves nothing. */
  private async isLost(record: SendRecord): Promise<boolean> {
    const { account, chainId, now } = this.deps;
    if (now() - record.sentAt < LOST_AFTER_MS) return false;
    return pendingNonce(chainId, account)
      .then((next) => standingOf(chainId, record, next, now()))
      .then((standing) => standing === "lost")
      .catch(() => false);
  }

  /**
   * Writes how records ended, under the account's lock. Without the lock or the storage, or once the account is no longer
   * this one, nothing is written: the chain is read again later.
   */
  private keep(settled: readonly SendRecord[]): Promise<void> {
    return this.locked((records) => settleRecords(records, this.deps.account, settled));
  }

  private locked(write: (records: RecordStore) => void): Promise<void> {
    const { account, lock, records } = this.deps;
    return lock(account, async () => {
      if (!this.ended) write(records);
    }).catch(() => undefined);
  }

  /** Watches a step found on its way in the records, then shows how the records settle. */
  private async follow(hash: Hex, mine: () => boolean, orLost: boolean): Promise<void> {
    if ((await this.watch(hash, mine, orLost)).kind === "stale") return;
    if (!(await this.fromRecords(mine)) && mine()) await this.lostSight();
  }

  /**
   * The purchase's state from the account's records, when they say something: a step still on its way is shown and
   * watched; a recent settled one shows how it ended. Only the last confirmation counts, with what shares its nonces.
   * Answers whether the records set the state, or would have while `mine` no longer holds the view. `within`: how long
   * ago a settled one may have been learned.
   */
  private async fromRecords(mine: () => boolean, within = SETTLED_RECENT_MS): Promise<boolean> {
    const { account, chainId } = this.deps;
    if (!recordsOf(this.deps.records.show(account), this.key).some((r) => r.outcome !== "refused")) return false;
    const all = await this.resolved();
    const sent = recordsOf(all, this.key).filter((r) => r.outcome !== "refused");
    const { attempt } = sent[sent.length - 1]!;
    const nonces = new Set(sent.filter((r) => r.attempt === attempt).map((r) => r.nonce));
    const took = (nonce: number) => sent.some((r) => r.nonce === nonce && (r.outcome === "success" || r.outcome === "reverted"));
    // Of two transactions at one nonce, the one that was mined is what became of the step.
    const shown = sent.filter((r) => nonces.has(r.nonce) && !(r.outcome === "dropped" && took(r.nonce)));
    const now = this.deps.now();
    const open = shown.filter(unresolved);
    const recent = shown.filter((r) => !unresolved(r) && now - (r.settledAt ?? r.sentAt) < within);
    if (open.length === 0 && recent.length === 0) return false;
    const newest = open[open.length - 1];
    // How an approval ended shows on the chain, and the next offer may not be the one it was for.
    if ((this.purchase.kind === "offer" || (this.purchase.kind === "action" && actionAgain(this.purchase.action))) && !newest) return false;
    // Mined, and its receipt doesn't say what it took down: the chain says whether the one reviewed is still there.
    if (!newest && shown.some(minedUnsaid)) return false;
    // A transfer that went through is no answer once the token is back: it can be given again.
    const arrived = !newest && shown.some((r) => r.step === "buy" && r.outcome === "success");
    const ownerNow = this.purchase.kind === "transfer" && arrived ? await this.ownerNow() : undefined;
    if (ownerNow === account.toLowerCase()) return false;
    const wentTo = this.purchase.kind === "transfer" && !newest && !arrived ? await this.whereItWent() : null;
    const lost = newest !== undefined && (await this.isLost(newest));
    // A lost step behind another one at a lower nonce can't be replaced until that one is: a new try would be refused.
    const replaceable = lost && (await nonceFor(chainId, account, all, this.key, now).then((found) => found.kind === "free", () => false));
    if (!mine()) return true;

    // While two tries are out at one nonce, the one followed is the one shown.
    const current = newest ? shown.filter((r) => r.nonce !== newest.nonce || r === newest) : shown;
    const last = (step: SendStep) => [...current].reverse().find((r) => r.step === step);
    const reset = last("reset");
    const approve = last("approve");
    const buy = last("buy");
    const stepOf = (step: SendStep, record: SendRecord | undefined): Step => ({
      step,
      state: record ? stateOf(record) : "waiting",
      ...(record?.fee ? { fee: BigInt(record.fee) } : {}),
      ...(record ? { hash: record.hash } : {}),
    });
    this.plan = null;
    this.steps = [...(reset ? [stepOf("reset", reset)] : []), ...(reset || approve ? [stepOf("approve", approve)] : []), ...(this.purchase.kind === "offer" ? [] : [stepOf("buy", buy)])];
    const { hash } = newest ?? (buy ?? approve ?? reset)!;
    if (newest) {
      const old = open.every((r) => now - r.sentAt >= UNCONFIRMED_AFTER_MS);
      this.set({ review: null, txUrlHash: hash, replaceable, sentHere: this.hashes.has(hash), send: lost || old ? { kind: "unconfirmed" } : { kind: "sending", steps: this.screenSteps() } });
      if (!old) void this.follow(newest.hash, mine, !replaceable);
      return true;
    }
    const doneKind = doneKindOf(this.purchase);
    if (buy?.outcome === "success" && doneKind) {
      this.set({ txUrlHash: hash, replaceable: false, send: null, done: { kind: doneKind, steps: this.screenSteps(), ...(removalOf(buy) === "another" ? { another: true as const } : {}), ...(ownerNow === null ? { unverified: true as const } : {}) } });
      return true;
    }
    if (buy?.outcome === "success") {
      const price = buy.price !== undefined ? BigInt(buy.price) : this.askedPrice();
      this.set({ txUrlHash: hash, replaceable: false, send: { kind: "complete", item: this.purchase.item, ...(price !== undefined ? { price } : {}), steps: this.sentSteps().map((s) => ({ ...s, state: "confirmed" as const })) as never } });
      return true;
    }
    const halfway = await this.halfway();
    if (!mine()) return true;
    this.set({ txUrlHash: hash, replaceable: false, wentTo, ...halfway });
    const ended = (outcome: SendRecord["outcome"]) => [buy, approve, reset].some((r) => r?.outcome === outcome);
    // Neither: an approve (or its reset) went through and the rest was never sent (the page closed in between).
    const reason = ended("reverted") ? "reverted" : ended("dropped") ? "dropped" : "rejected";
    this.fail(reason, reason === "rejected" && halfway.stillHeld === false ? "moved" : null);
    return true;
  }
}

/** Whether `record` is a removal that was mined and whose receipt doesn't say what came down. */
const minedUnsaid = (record: SendRecord): boolean => record.outcome === "success" && removalOf(record) === "unsaid";

/** How a watched step that was mined ended. A removal that doesn't say what came down is left to the records, and then to the chain. */
function watched(mined: SendRecord): Watched {
  if (minedUnsaid(mined)) return { kind: "records" };
  return { kind: mined.outcome as "success" | "reverted", fee: mined.fee === undefined ? null : BigInt(mined.fee), ...(mined.outcome === "success" && removalOf(mined) === "another" ? { another: true } : {}) };
}

/** What a NAME's transfer left halfway leaves (`halfway`, `stillHeld`, `stillGiven`). */
type Halfway = Pick<PurchaseView, "stillHeld" | "stillGiven" | "halfway">;

/**
 * A NAME's record that went and isn't the recipient's anymore, with the NAME not known to have left: its own step would only
 * be refused for that, whatever fee is confirmed for it.
 */
const controlLeft = ({ stillHeld, stillGiven }: Halfway) => stillHeld !== false && stillGiven === false;

function stateOf(record: SendRecord): ShopEthereumSentStep["state"] {
  if (record.outcome === "success") return "confirmed";
  if (record.outcome === "reverted") return "failed";
  if (record.outcome === undefined) return "sent";
  return "waiting";
}

const maxOf = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const minOf = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * Each step's gas limit from its estimate. An approve's with its margin: after a reset, at least the approve's ceiling,
 * since it can only be estimated once the reset lands, and that estimate was the reset's. The purchase's with its margin,
 * or as given (its ceiling) when it can only be tried after its approve.
 */
function stepGas(approveEstimate: bigint | null, buyEstimate: bigint, approve: { reset: boolean } | null): { approve: bigint | null; buy: bigint } {
  const gas = approveEstimate === null ? null : approve?.reset ? maxOf(withMargin(approveEstimate), APPROVE_GAS_CEILING) : withMargin(approveEstimate);
  return { approve: gas, buy: approve ? buyEstimate : withMargin(buyEstimate) };
}

/**
 * The fee of every step together. At most: each limit at the most per gas, with a reset and its approve both at the
 * approve's limit. About: the estimates (an approve from zero after its reset) at today's base fee and tip.
 */
function stepFees(gas: { approve: bigint | null; buy: bigint }, approveEstimate: bigint | null, buyEstimate: bigint, approve: { reset: boolean } | null, terms: FeeTerms): { likely: bigint; max: bigint } {
  const approves = gas.approve === null ? 0n : approve?.reset ? 2n : 1n;
  const max = ((gas.approve ?? 0n) * approves + gas.buy) * terms.maxFeePerGas;
  const likelyApprove = approveEstimate === null ? 0n : approve?.reset ? approveEstimate + APPROVE_FROM_ZERO_GAS : approveEstimate;
  return { likely: (likelyApprove + buyEstimate) * (terms.baseFeePerGas + terms.maxPriorityFeePerGas), max };
}

/**
 * The network fee of a listing's purchase for `account` on `chainId`, about and at most, and the ETH the account holds
 * there, worked out as an email account's review does (`latestPlan`): for a connected wallet's dialog to tell, before
 * Buy, whether its ETH covers the fee. One difference: when the purchase can only be tried after its approve, its likely
 * fee counts the gas measured for it, not its ceiling. The wallet sets its own most, and is held back on the likely fee,
 * which the ceiling would raise past what the purchase takes. All read at one block. Null when it can't be told: a read failed or wasn't
 * answered, or a step's call won't estimate (the listing may be gone or changed, which the dialog finds out on its own).
 * Null too for an account with code (a Safe, a smart wallet, an EIP-7702 delegated key), or whose code can't be read:
 * whoever sends its transaction may pay the fee, so its own ETH tells nothing. A failed balance read alone leaves
 * `balance` null. Only a legacy order's purchase and a trade's.
 */
export async function readEthereumFee(purchase: Extract<EthereumPurchase, { kind: "legacy" | "trade" }>, account: string, chainId: EthereumChainId, sleep: Sleep): Promise<ShopEthereumFunds["eth"]> {
  const venue = venueOf(purchase, account, chainId);
  if (venue === null) return null;
  const block = await headBlock(chainId).catch(() => null);
  if (block === null) return null;
  const needed = venueManaAmount(venue);
  const spender = venueContract({ venue });
  const mana = ethereumMana(chainId);
  const [code, balance, allowance, terms] = await Promise.all([
    onceBlockIsThere(() => codeAt(chainId, account, block), sleep).catch(() => null),
    onceBlockIsThere(() => balanceAt(chainId, account, block), sleep).catch(() => null),
    onceBlockIsThere(() => callAt(chainId, block, { address: mana, abi: ERC20_ABI, functionName: "allowance", args: [account, spender] }), sleep).then((v) => v as bigint).catch(() => null),
    quoteFeeTerms(chainId).catch(() => null),
  ]);
  // Any code at all, a delegation included, and not only a contract's: no code is the one case its own ETH pays.
  if (code !== "0x" || allowance === null || terms === null) return null;
  const covered = isUsdPegged(venue) ? allowance === needed : allowance >= needed;
  const approve = covered ? null : { token: mana, spender, amount: needed, reset: allowance > 0n };
  const draft = { kind: "ethereumPurchase" as const, account, chainId, venue, approve, fee: { maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, gas: { approve: null, buy: 1n } }, clock: null };
  try {
    const estimate = (step: SendStep) => onceBlockIsThere(() => estimateGasAt(chainId, { from: account, ...stepCall(draft, step)! }, block), sleep);
    const [first] = stepsOf(draft);
    const approveEstimate = first && first !== "buy" ? await estimate(first) : null;
    // The purchase can't be tried before its approve: its ceiling stands for it at most, and what it was measured to take
    // for about.
    const buyEstimate = approve ? ceilingFor(venue) : await estimate("buy");
    const { likely, max } = stepFees(stepGas(approveEstimate, buyEstimate, approve), approveEstimate, approve ? measuredFor(venue, chainId) : buyEstimate, approve, terms);
    return { likelyFee: likely, maxFee: max, balance };
  } catch {
    return null;
  }
}

/**
 * The ETH `account` pays its own fees with on `chainId`, read alone: for a wallet's reading whose fee couldn't be told
 * again, to set against the fee the last one told. Null while it can't be read; "not-its-own" once the account has code,
 * whose own ETH `readEthereumFee` doesn't count either.
 */
export async function readEthereumHeld(account: string, chainId: EthereumChainId, sleep: Sleep): Promise<bigint | null | "not-its-own"> {
  const block = await headBlock(chainId).catch(() => null);
  if (block === null) return null;
  const [code, balance] = await Promise.all([
    onceBlockIsThere(() => codeAt(chainId, account, block), sleep).catch(() => null),
    onceBlockIsThere(() => balanceAt(chainId, account, block), sleep).catch(() => null),
  ]);
  if (code === null) return null;
  return code === "0x" ? balance : "not-its-own";
}

/** A purchase's fee with what taking over a used NAME's ENS record adds, when it has to be (`record`). */
const withRecordFee = ({ likely, max }: { likely: bigint; max: bigint }, record: boolean, terms: FeeTerms): { likely: bigint; max: bigint } =>
  record ? { likely: likely + RECORD_GAS.measured * (terms.baseFeePerGas + terms.maxPriorityFeePerGas), max: max + RECORD_GAS.ceiling * terms.maxFeePerGas } : { likely, max };

/** The most `plan` lets taking over the NAME's ENS record cost; null when it has nothing to take over. */
const recordMaxOf = ({ record, terms }: Plan): bigint | null => (record ? RECORD_GAS.ceiling * terms.maxFeePerGas : null);

/** What a legacy order's purchase or a trade was measured to take (`BUY_GAS_MEASURED`); the ceiling for anything else. */
function measuredFor(venue: EthereumVenue, chainId: EthereumChainId): bigint {
  if (venue.kind === "legacy") return venue.fingerprint ? BUY_GAS_MEASURED.estate : BUY_GAS_MEASURED.legacy;
  if (venue.kind === "trade") return venue.nft.contract === landNetwork(chainId).estate.toLowerCase() ? BUY_GAS_MEASURED.estateTrade : BUY_GAS_MEASURED.landTrade;
  return ceilingFor(venue);
}

function ceilingFor(venue: EthereumVenue): bigint {
  // None has a call of its own to estimate after an approve.
  if (venue.kind === "offer" || venue.kind === "cancel" || venue.kind === "transfer" || venue.kind === "action") return 0n;
  if (venue.kind === "legacy") return venue.fingerprint ? BUY_GAS_CEILING.estate : BUY_GAS_CEILING.legacy;
  if (venue.kind === "rent") return rentGasCeiling(venue.parcels);
  return BUY_GAS_CEILING[venue.kind];
}
