import { readJson } from "./response.mts";
import { decodeFunctionData, isAddress, erc20Abi, formatEther, maxUint256, parseEther, type Hex } from "viem";
import { CALLS } from "./asked.mts";
import { creditReview } from "./listing-credits.mts";
import { creditListings, listingCase, matrix, moments, signsPurchase, type ListingCase } from "./listing-states.mts";
import { armMoment, armPurchase, cancellationCall, proveFork, requireBehind, safeText, verifySeed, type Purchase, type Seed } from "./cancelled-gate.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { pressNow } from "./presses.mts";
import { maskAddresses } from "./report.mts";
import { PAGE_MS, type Context, type Scenario } from "./scenarios.mts";
import { buyButton, payButton, priceIn, reviewItem, text, tokenUrl } from "./shop.mts";
import { holdBuyer, screen, watchDialog } from "./stale-buy.mts";
import { accepts, letsSpendMana } from "./stops.mts";

const one = parseEther("1");
const words = (s: string) => maskAddresses(safeText(s));
const balance = (c: Context) => c.chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "balanceOf", args: [c.b.address] });

async function listed(c: Context, seed: Seed) {
  async function get<T>(path: string) {
    const response = await fetch(c.sites + "/shop-api/v1/" + path, { redirect: "error", signal: AbortSignal.timeout(8000) });
    return (await readJson(response, "The Shop could not confirm the seeded listing") as { data: T }).data;
  }
  const { contract, tokenId, tradeId } = seed;
  const query = "contractAddress=" + contract;
  if (tokenId) {
    type Row = { nft: { tokenId: string; owner: string }; order?: { status: string; price: string; tradeId: string } };
    const [row] = await get<Row[]>("nfts?" + query + "&tokenId=" + tokenId);
    if (row?.nft.tokenId !== tokenId || row.nft.owner.toLowerCase() !== c.a.address.toLowerCase() ||
        row.order?.status !== "open" || row.order.price !== String(one) || row.order.tradeId !== tradeId)
      throw new Error("The Shop does not show A's signed resale for 1 MANA");
  } else {
    type Row = { itemId: string; contractAddress: string; tradeId?: string; price: string; available: number };
    const items = await get<Row[]>("items?" + query + "&isOnSale=true&first=100");
    if (!items.some(i => i.contractAddress.toLowerCase() === contract.toLowerCase() && i.itemId === "0" &&
      i.tradeId === tradeId && i.available > 0 && i.price === String(one)))
      throw new Error("The Shop does not show the creator's signed item listing for 1 MANA");
  }
  const trade = await get<{ signature: Hex }>("trades/" + tradeId);
  if (!/^0x[\da-f]{130}$/i.test(trade.signature)) throw new Error("The seeded listing has no signature");
  return trade.signature;
}

async function observe(c: Context, s: StepTools, local: Purchase, before: bigint, height: bigint, nonce: number, approval?: Hex) {
  const { lock, seed } = local;
  const { chain } = c;
  const [after, head, pending] = await Promise.all([balance(c), chain.getBlockNumber({ cacheTime: 0 }),
    chain.getTransactionCount({ address: seed.relay, blockTag: "pending" })]);
  s.note("B's MANA before and after Buy: " + formatEther(before) + " → " + formatEther(after) + ".");
  if (head < height || head - height > 128n) throw new Error("The relay's transaction could not be verified against the press block");
  let sent = 0;
  for (let blockNumber = height + 1n; blockNumber <= head; blockNumber++) {
    const block = await chain.getBlock({ blockNumber, includeTransactions: true });
    for (const tx of block.transactions) {
      if (tx.from.toLowerCase() !== seed.relay.toLowerCase()) continue;
      sent++;
      s.sent(tx.hash, "the relay");
      const receipt = await chain.getTransactionReceipt({ hash: tx.hash });
      s.note("Relay transaction at block " + blockNumber + ": " + receipt.status + ".");
      if ((approval && tx.hash !== approval) || tx.to?.toLowerCase() !== (approval ? AMOY.mana : AMOY.marketplace).toLowerCase() ||
          tx.value || !lock.matches(tx.input) || sent > 1)
        throw new Error("An unexpected transaction left the isolated relay");
    }
  }
  if (pending !== nonce + sent) throw new Error("The local relay has an unresolved transaction");
  if (!sent) s.note("No relay transaction mined or pending through block " + head + ".");
  if (sent !== (approval ? 1 : 0) || before !== after) throw new Error("The relay's transactions or B's MANA do not match the expected outcome");
}

export function listingStopped(body: string, authorizedHere = false) {
  const clean = body.replace(/\s+/g, " ");
  const correct = authorizedHere ? "Your MANA is authorized, but this item is no longer available, so nothing was bought." :
    "This item is no longer available, so nothing was bought.";
  if (clean.includes("This item is no longer available.")) throw new Waiting("Repeat before the index catches up. The Shop already knew the item was no longer available.");
  return clean.includes(correct);
}

async function press(c: Context, s: StepTools, cancelled: Seed, signature: Hex) {
  const local = c.localPurchase!;
  const { lock, seed } = local;
  const { wallet, page } = c.b;
  const start = wallet.wanted.length;
  const history = await page.evaluateHandle(watchDialog);
  const [before, nonce] = await Promise.all([balance(c), c.chain.getTransactionCount({ address: seed.relay, blockTag: "pending" })]);
  let height: bigint | undefined;
  try {
    if (before < one || await listed(c, seed) !== signature) throw new Error("The original listing and B's funds are required");
    const at = await armPurchase(local, c.chain, cancelled, signature);
    height = at.head;
    s.note("Buy for 1 MANA. Trade index at " + at.s.lastBlock + ", folded through " + at.s.foldedBlock +
      ". Cancellation at " + at.block + ", chain at " + height + ".");
    if (await payButton(page).isVisible()) await pressNow(payButton(page), { timeout: 5000 });
    else throw new Waiting("Repeat while the purchase is still open at the press");
    const until = Date.now() + PAGE_MS;
    while (Date.now() < until) {
      const shown = await screen(page);
      const asked = wallet.wanted[start];
      if (asked) {
        await asked.answered;
        if (shown.warning || /no longer available/i.test(shown.words) || /try again|couldn.t|failed|purchase complete|pay the fee yourself/i.test(shown.words)) break;
      } else if (listingStopped(shown.words) && !shown.available.length && !await payButton(page).isVisible()) {
        return "The Shop explains that the listing ended before asking B's wallet.";
      } else if (shown.warning || shown.available.includes("authorize-step-action")) break;
      await page.waitForTimeout(100);
    }
    if (wallet.wanted.length > start) throw new Error("The Shop asked B's wallet about a cancelled purchase for 1 MANA");
    throw new Error("The Shop did not stop the purchase and explain that the listing ended");
  } finally {
    lock.close();
    const requests = wallet.wanted.slice(start);
    const state = lock.state;
    s.note("Wallet asked: " + (requests.map(w => words(w.asked.what)).join(", ") || "no") +
      ". Purchase signed: " + state.signed + ". Sent to relay: " + state.posted + ". Answer: " + state.answer +
      ". Duplicate attempts: " + state.duplicates + ".");
    const fallback = requests.some(w => w.asked.what.endsWith("pay the gas"));
    s.note((state.posted && /^HTTP [45]/.test(state.answer) ? "After the relay refused, the wallet" : "The wallet") +
      (fallback ? " was asked to pay for it itself. It refused." : " was not asked to pay for it itself."));
    try {
      const screens = await history.evaluate(stop => stop());
      for (const [i, body] of screens.entries()) s.note("Screen " + (i + 1) + "\n" + words(body));
    } finally {
      await history.dispose();
      if (height !== undefined) await observe(c, s, local, before, height, nonce);
    }
    if (requests.length) throw new Error("B's wallet was asked " + words(requests[0]!.asked.what) + " after cancellation");
  }
}

export function expiryWait(expiry: number, now: number) {
  const ms = expiry * 1000 - now;
  if (!Number.isSafeInteger(expiry) || ms <= 0 || ms > 180_000)
    throw new Waiting("Repeat with a listing still valid for up to three minutes when B opens Buy");
  return ms + 1000;
}

export function replacement(old: string, next?: string, price?: string) {
  if (!next || next === old || !/^[\w-]{1,128}$/.test(next) || price !== String(parseEther("1.5")))
    throw new Waiting("A distinct replacement at 1.5 MANA is needed");
  return next;
}

export function sameAttempt(id: string, allowed: bigint, before: string, now: string) {
  if (allowed !== (listingCase(id)!.allowed ? one : 0n) || before !== now)
    throw new Waiting("The allowance or original listing does not match this case");
}

const permission = (c: Context) => c.chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "allowance",
  args: [c.b.address, AMOY.marketplace] });

function checkedListing(seed: Seed, signature: Hex) {
  try {
    const call = cancellationCall(seed, signature, seed.cancelInput!);
    const decoded = decodeFunctionData({ abi: CALLS, data: seed.cancelInput! });
    if (decoded.functionName !== "cancelSignature") throw new Error();
    const { uses, expiration } = decoded.args[0][0]!.checks;
    if (seed.uses !== 1 || uses !== 1n || expiration !== BigInt(seed.expirySeconds!)) throw new Error();
    return call;
  } catch { throw new Waiting("A single-use signed listing matching the Shop is required"); }
}

async function endListing(c: Context, s: StepTools, row: ListingCase, signature: Hex) {
  const { run, seed } = c.localPurchase!;
  checkedListing(seed, signature);
  const old = await c.chain.getBlock({ blockTag: "latest" });
  if (old.timestamp >= BigInt(seed.expirySeconds!)) throw new Waiting("Repeat while the original listing is live");
  if (row.end === "expired") {
    const delay = expiryWait(seed.expirySeconds!, Date.now());
    s.note("B's page and the chain keep real time. Open at " + old.timestamp + ", expiry " + seed.expirySeconds + ".");
    await c.b.page.waitForTimeout(delay);
    const mined = await run.helper("mine");
    if (mined.caseId !== row.id || !Number.isSafeInteger(mined.block)) throw new Waiting("The expiry block was not confirmed");
    const block = await c.chain.getBlock({ blockNumber: BigInt(mined.block!) });
    if (Number(block.timestamp) !== mined.timestamp || Number(block.timestamp) <= seed.expirySeconds! || block.number <= old.number)
      throw new Waiting("The new local block must be past expiry");
    return block.number;
  }
  const action = row.end === "used" ? "consume" : "cancel";
  const changed = await run.helper(action, seed.tradeId);
  verifySeed(run, changed, seed.contract, seed.relay, seed);
  const hash = changed.receipt!;
  const [tx, receipt] = await Promise.all([c.chain.getTransaction({ hash }), c.chain.getTransactionReceipt({ hash })]);
  if (receipt.status !== "success" || receipt.blockNumber <= old.number || tx.to?.toLowerCase() !== AMOY.marketplace.toLowerCase() ||
      tx.value !== 0n || tx.blockHash !== receipt.blockHash) throw new Waiting("A fresh successful action on the seeded listing is required");
  if (row.end === "used") {
    const visitor = changed.buyerC;
    if (!visitor || !isAddress(visitor) || [seed.seller, seed.buyer].some(a => a.toLowerCase() === visitor.toLowerCase()) ||
        tx.from.toLowerCase() !== visitor.toLowerCase() ||
        tx.input.toLowerCase() !== checkedListing({ ...seed, buyer: visitor }, signature).toLowerCase())
      throw new Waiting("C must have taken the last use of this listing directly");
  } else {
    if (tx.from.toLowerCase() !== seed.seller.toLowerCase() || tx.input.toLowerCase() !== seed.cancelInput!.toLowerCase())
      throw new Waiting("A must have cancelled the reviewed listing");
    if (row.end === "repriced") {
      const next = replacement(seed.tradeId, changed.replacementId, changed.replacementPriceWei);
      const response = await fetch(c.sites + "/shop-api/v1/trades/" + next, { redirect: "error", signal: AbortSignal.timeout(8000) });
      type Asset = { contractAddress: string; assetType: number; value?: string; tokenId?: string; itemId?: string; amount?: string };
      const { data } = await response.json() as { data?: { signature?: string; signer?: string; received?: Asset[]; sent?: Asset[] } };
      const item = data?.sent?.[0];
      if (!response.ok || !data?.signature || data.signature === signature || data.signer?.toLowerCase() !== seed.seller.toLowerCase() ||
          data.received?.length !== 1 || data.received[0]?.contractAddress.toLowerCase() !== AMOY.mana.toLowerCase() ||
          (data.received[0].amount ?? data.received[0].value) !== changed.replacementPriceWei || data.received[0].assetType !== 1 ||
          !item || data.sent?.length !== 1 || item.contractAddress.toLowerCase() !== seed.contract.toLowerCase() ||
          item.assetType !== (row.resale ? 3 : 4) || (item.tokenId ?? item.itemId ?? item.value) !== (seed.tokenId ?? seed.itemId)) throw new Waiting("The Shop must have A's new listing at 1.5 MANA");
    }
  }
  s.sent(hash, row.end === "used" ? "C" : "A");
  return receipt.blockNumber;
}

type CreditReview = Awaited<ReturnType<typeof creditReview>>;

async function heldPress(c: Context, s: StepTools, row: ListingCase, block: bigint, credit?: CreditReview) {
  const { run, seed } = c.localPurchase!;
  const { page, wallet } = c.b;
  const start = wallet.wanted.length;
  if (!wallet.holds || wallet.localPurchase || wallet.standIn || signsPurchase(row.id)) throw new Error("B must refuse all requests");
  holdBuyer(wallet, false);
  const history = await page.evaluateHandle(watchDialog);
  const before = await balance(c);
  const note = async (action: string) => {
    const [status, head, allowed] = await Promise.all([run.helper("status"), proveFork(run, seed), permission(c)]);
    verifySeed(run, status, seed.contract, seed.relay, seed);
    sameAttempt(row.id, allowed, seed.tradeId, status.tradeId);
    const latest = await c.chain.getBlock({ blockNumber: head });
    const detail = action + " for 1 MANA. Trade index " + status.lastBlock + ", folded " + status.foldedBlock +
      ", chain " + head + ", listing ended at block " + block + ". Chain time " + latest.timestamp + ", expiry " + seed.expirySeconds + ".";
    s.note(detail);
    if (head < block || (row.end === "expired" && Number(latest.timestamp) <= seed.expirySeconds!)) throw new Waiting(detail);
    if (row.end !== "expired") requireBehind(status, block, head);
  };
  try {
    const pressed = new Set<string>();
    const until = Date.now() + PAGE_MS;
    while (Date.now() < until) {
      const shown = await screen(page);
      if (!pressed.size && shown.words.includes("This item is no longer available.")) await note("The page stopped before Buy");
      if (wallet.wanted.length > start) throw new Error("The wallet was asked after the listing ended");
      if (credit && shown.available.includes("authorize-step-action")) throw new Error("The Shop asked B to authorize MANA for a cancelled listing");
      if (listingStopped(shown.words)) {
        if (!pressed.size) {
          await note("The page stopped before Buy");
          if (row.end !== "expired") throw new Waiting("Repeat while Buy is still offered");
        }
        if (shown.available.length || await payButton(page).isVisible()) throw new Error("The Shop still offers the purchase");
        return "B sees the listing ended. No wallet request.";
      }
      if (shown.warning) throw new Error("The Shop gave a different reason. " + words(shown.warning));
      const approve = shown.available.includes("authorize-step-action");
      const action = approve ? "Authorize MANA" : "Buy";
      const button = approve ? page.getByTestId("authorize-step-action") : payButton(page);
      if (!pressed.has(action) && await button.isVisible()) {
        await credit?.ready();
        await note(action);
        if (wallet.wanted.length > start) break;
        pressed.add(action);
        if (approve) s.permission();
        await pressNow(button, { timeout: 5000 });
      } else await page.waitForTimeout(100);
    }
    throw new Error("The Shop did not explain that the item is no longer available and nothing was bought");
  } finally {
    const requests = wallet.wanted.slice(start);
    for (const w of requests) s.note("Wallet asked " + words(w.asked.what) + ". Refused.");
    try {
      const screens = await history.evaluate(stop => stop());
      for (const [i, body] of screens.entries()) s.note("Screen " + (i + 1) + "\n" + words(body));
    } finally { await history.dispose(); }
    const after = await balance(c);
    s.note("B's MANA before and after: " + formatEther(before) + " → " + formatEther(after) + ".");
    if (before !== after || wallet.submissions || wallet.bound.length) throw new Error("B's wallet or MANA changed");
    if (requests.length) throw new Error("B's wallet was asked " + words(requests[0]!.asked.what));
  }
}

function cancelled(row: ListingCase): Scenario {
  const { id, resale, allowed, end } = row;
  const signed = signsPurchase(id);
  const payingCredits = creditListings.some(r => r.id === id);
  const method = id === "UC-12z" ? "Credits and MANA" : "Credits alone";
  const event = {
    used: "C buys the only use of this listing on local Amoy",
    cancelled: "A cancels the listing on local Amoy",
    expired: "The listing expires in real time and the local runner mines a block",
    repriced: "A cancels and lists again at 1.5 MANA on local Amoy",
  }[end];
  const title = (resale ? "Buy a resale" : "Buy a new item") + " after " +
    ({ used: "C takes the last copy on that listing", cancelled: "A takes it down", expired: "the listing expires", repriced: "A changes the price" })[end];
  return {
    id, uc: id, roles: { b: payingCredits ? "tries to buy with " + method : "tries to buy for 1 MANA" }, localOnly: true, unfilmed: true,
    title: payingCredits ? title + " with " + method : title + (allowed ? ", with MANA authorized" : ", without MANA authorized"),
    pending: async () => "the isolated local Shop with the cancellation helper and this case alone",
    steps(c) {
      const asset = resale ? { contract: c.item.contract, tokenId: "1" } : c.item;
      let signature!: Hex;
      let credit: CreditReview | undefined;
      let cancelled!: Seed;
      let block!: bigint;
      return [{
        name: payingCredits ? "B chooses " + method + " on A's open signed creator listing with MANA permission off" :
          "B reviews the signed " + (resale ? "resale" : "creator listing") + " for 1 MANA with permission " + (allowed ? "on" : "off"),
        part: "given", actor: "B", async run(s) {
          if (!c.localPurchase || !c.gas) throw new Error("Only the isolated local purchase is allowed");
          signature = await listed(c, c.localPurchase.seed);
          const { page } = c.b;
          if (await permission(c) !== (allowed ? one : 0n) || await balance(c) < one)
            throw new Waiting("B needs the seeded allowance and enough MANA");
          if (!signed) checkedListing(c.localPurchase.seed, signature);
          if (payingCredits) {
            credit = await creditReview(c, id === "UC-12z");
            await credit.open(s);
            if (await listed(c, c.localPurchase.seed) !== signature) throw new Error("The creator listing changed during review");
            s.note("A's signed listing was open when B opened Buy. B has not confirmed.");
          } else if (resale) {
            await page.goto(tokenUrl(c.sites, { contract: c.item.contract, tokenId: "1" }));
            await buyButton(page).waitFor({ timeout: PAGE_MS });
            if (priceIn(await text(page, "item-price")) !== 1) throw new Error("B did not see the seeded price");
            await buyButton(page).click();
            await payButton(page).waitFor({ timeout: PAGE_MS });
          } else if (priceIn(await reviewItem(page, c.sites, c.item, "mana", s)) !== 1) throw new Error("B did not see 1 MANA");
          s.note(words(await page.getByTestId("buy-modal").innerText()));
        },
      }, {
        name: event + " while B has Buy open", actor: "Chain", part: "when",
        async run(s) {
          if (!signed) {
            block = await endListing(c, s, row, signature);
            if (credit) s.note("A cancelled that listing on chain in block " + block + " before B confirmed.");
            return;
          }
          const { run, seed } = c.localPurchase!;
          cancelled = await run.helper("cancel", seed.tradeId);
          verifySeed(run, cancelled, seed.contract, seed.relay, seed);
          s.sent(cancelled.receipt!, "A");
        },
      }, {
        name: payingCredits ? "B confirms while the index is behind. The Shop says “This item is no longer available, so nothing was bought.” No hold or wallet request" :
          "B presses Buy" + (allowed ? "" : " and Authorize if offered") + ". The Shop explains why it stopped before asking the wallet",
        actor: "B", part: "then", asks: signed ? [{ maybe: accepts("listing", [{ asset, price: "1" }], false) }] : undefined,
        async run(s) {
          if (signed) return press(c, s, cancelled, signature);
          try { return await heldPress(c, s, row, block, credit); }
          finally { await credit?.finish(s); }
        },
      }];
    },
  };
}

async function duringPurchase(c: Context, s: StepTools, signature: Hex, approval: boolean) {
  const local = c.localPurchase!;
  const { run, seed, lock } = local;
  const { page, wallet } = c.b;
  const start = wallet.wanted.length;
  const [before, nonce] = await Promise.all([balance(c), c.chain.getTransactionCount({ address: seed.relay, blockTag: "pending" })]);
  if (await listed(c, seed) !== signature) throw new Waiting("A's original signed listing is needed");
  if (approval) s.note("B is asked for an unlimited permission, on the local chain only. Only V3 may spend MANA.");
  const { observed, head } = await armMoment(local, c.chain, signature,
    () => s.shot("A has cancelled the listing, before B gets the answer", false));
  const screens = await page.evaluateHandle(watchDialog);
  const note = async (label: string) => {
    const [status, latest] = await Promise.all([run.helper("status"), proveFork(run, seed)]);
    verifySeed(run, status, seed.contract, seed.relay);
    s.note(label + " for 1 MANA. Trade index " + status.lastBlock + ", folded " + status.foldedBlock + ", chain " + latest + ".");
  };
  try {
    await note("Buy");
    await payButton(page).click({ timeout: 5000 });
    let pressed = false;
    const until = Date.now() + PAGE_MS;
    while (Date.now() < until) {
      const shown = await screen(page);
      if (c.b.cut.length || wallet.wanted.length > start + 1) break;
      if (approval && !pressed && shown.available.includes("authorize-step-action")) {
        await note("Authorize MANA");
        pressed = true;
        s.permission();
        await page.getByTestId("authorize-step-action").click({ timeout: 5000 });
      } else if (listingStopped(shown.words, approval)) {
        const { state } = lock;
        if (!observed.cancelled || !state.signed || state.posted !== approval || wallet.wanted.length !== start + 1 ||
            (approval && (!pressed || !observed.approval))) throw new Error("The purchase stopped at the wrong point");
        if (shown.available.length || await payButton(page).isVisible()) throw new Error("The Shop still offers the ended listing");
        return "The Shop stopped after A cancelled without asking B to send a transaction.";
      } else if (shown.warning || (!approval && shown.available.includes("authorize-step-action"))) break;
      else await page.waitForTimeout(100);
    }
    throw new Error("The Shop did not stop with the expected explanation after cancellation");
  } finally {
    lock.close();
    const requests = wallet.wanted.slice(start);
    for (const w of requests) s.note("Wallet asked " + words(w.asked.what) + ".");
    if (observed.cancelled) s.sent(observed.cancelled, "A");
    if (observed.blocks) s.note(observed.blocks);
    s.note((approval ? "Approval" : "Purchase") + " signed: " + lock.state.signed +
      ". Sent to relay: " + lock.state.posted + ". Answer: " + lock.state.answer + ".");
    s.note(requests.some(w => w.asked.what.endsWith("pay the gas") || w.asked.what.includes("eth_sendTransaction"))
      ? "B's wallet was asked to pay for it itself. It refused." : "B's wallet was not asked to pay for it itself.");
    try {
      for (const [i, body] of (await screens.evaluate(stop => stop())).entries()) s.note("Screen " + (i + 1) + "\n" + words(body));
    } finally {
      await screens.dispose();
      await observe(c, s, local, before, head, nonce, observed.approval);
    }
    if (requests.length > 1) throw new Error("B was asked for another transaction or signature after cancellation");
  }
}

function moment(row: ListingCase): Scenario {
  const approval = row.id === "UC-12w";
  const initial = cancelled(row);
  return {
    ...initial,
    title: approval ? "A takes the resale down after B authorizes MANA" : "A takes the resale down before the relay refuses the purchase",
    ...(!approval ? { note: "The relay refusal is simulated. A listing that ends while the wallet's own window is open can still be sent and revert." } : {}),
    steps(c) {
      let signature!: Hex;
      const review = initial.steps(c)[0]!;
      return [{ ...review, async run(s) {
        await review.run(s);
        signature = await listed(c, c.localPurchase!.seed);
      } }, {
        name: approval ? "B grants an unlimited permission, on the local chain only. A cancels on local Amoy before the approval reply reaches B. The Shop stops the purchase" :
          "B signs once. The runner holds the POST, A cancels and the runner simulates a refusal without contacting the relay. The Shop stops before asking B to pay gas",
        part: "then", actor: "B",
        asks: [approval ? letsSpendMana(AMOY.marketplace, formatEther(maxUint256), formatEther(maxUint256)) :
          accepts("listing", [{ asset: { contract: c.item.contract, tokenId: "1" }, price: "1" }], false)],
        run: s => duringPurchase(c, s, signature, approval),
      }];
    },
  };
}

export const CANCELLED = [...matrix.map(cancelled), ...moments.map(moment), ...creditListings.map(cancelled)];
