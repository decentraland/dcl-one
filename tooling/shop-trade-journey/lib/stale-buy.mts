import type { Page } from "playwright-core";
import { decodeFunctionData, erc20Abi, erc721Abi, parseEther, type Hex } from "viem";
import { CALLS, type Asked } from "./asked.mts";
import { saleIn } from "./chain.mts";
import { SEPOLIA_LAND, SEPOLIA_MASKS } from "./contracts.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { loopbackAnvil } from "./funding.mts";
import { SEPOLIA } from "./places.mts";
import { pressNow } from "./presses.mts";
import { maskAddresses } from "./report.mts";
import { PAGE_MS, type Context, type Person, type Scenario } from "./scenarios.mts";
import { buyButton, priceIn, landReadTo, shopApi, tokenUrl, type Token } from "./shop.mts";
import type { TestnetWallet } from "./wallet.mts";

const priceMissing = "The Shop did not explain that the price changed or the listing ended";
function requestFailure(asked: Asked, repriced: boolean) {
  const name = asked.call?.name;
  const action = name === "approve" ? "authorize MANA" :
    name === "accept" || name === "executeOrder" || name === "buy" ? "confirm the purchase" : "act";
  return (repriced ? priceMissing + ". " : "") + "The wallet was asked to " + action + " (" + maskAddresses(asked.what) + "). Nothing signed or sent.";
}

/** A may have used gas for the listing. B's attempt must never leave the wallet. */
export function holdBuyer(wallet: TestnetWallet, repriced: boolean) {
  wallet.refuses = true;
  wallet.allows = asked => { throw new Error(requestFailure(asked, repriced)); };
}

export function ended(words: string, repriced: boolean) {
  if (repriced) return /This item is no longer available(?:, so nothing was bought)?\./.test(words) || /price (?:for this item |has )?changed|price (?:is|was) different/i.test(words);
  return /item is no longer available|listing (?:is |was |has been )?(?:no longer (?:available|active)|sold|cancelled|removed|changed)|may have been sold or cancelled|seller isn['’]t selling|no longer (?:on sale|for sale)|isn['’]t (?:on|for) sale/i.test(words);
}

const approve = "authorize-step-action";
export function nextAction(available: string[], seen: Set<string>) {
  return [approve, "order-buy", "buy-modal-buy"].find(id => available.includes(id) && !seen.has(id));
}

// Keep short-lived screens as well as the one that remains after the wallet answers.
export function watchDialog() {
  const history: string[] = [];
  const read = () => {
    const panel = document.querySelector<HTMLElement>('[data-testid="land-trade-buy"], [data-testid="buy-modal"]');
    const words = panel?.innerText.trim();
    if (words && history.at(-1) !== words && history.length < 100) history.push(words);
  };
  read();
  const observer = new MutationObserver(read);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden", "aria-hidden", "disabled"] });
  return () => { observer.disconnect(); read(); return history; };
}

export async function screen(page: Page) {
  return page.evaluate(() => {
    const visible = (el: HTMLElement) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
    const find = (id: string) => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="' + id + '"]')).find(visible);
    const available = ["authorize-step-action", "order-buy", "buy-modal-buy"].filter(id => {
      const button = find(id);
      return button && !button.matches(':disabled,[aria-disabled="true"],[aria-busy="true"]');
    });
    const warning = ["price-changed", "purchase-changed", "seller-permission", "buy-error", "authorize-step-error", "order-price-moved"]
      .map(id => find(id)?.innerText.trim()).find(Boolean);
    const words = (find("land-trade-buy") ?? find("buy-modal"))?.innerText.trim() ?? "";
    return { available, warning, words };
  });
}

type AtPress = (action: string) => Promise<void>;
export async function tryOldPurchase(x: Person, s: StepTools, repriced: boolean, land?: AtPress, wearable = false) {
  const { page, wallet } = x;
  const start = wallet.wanted.length;
  holdBuyer(wallet, repriced);
  const screens = await page.evaluateHandle(watchDialog);
  const pressed = new Set<string>();
  const press = async (id: string) => {
    const button = page.getByTestId(id);
    await s.shot("Before pressing " + (await button.innerText()).trim());
    if (land) await land(id);
    if (wallet.wanted.length !== start) return;
    if (id === approve) s.permission();
    pressed.add(id);
    await (land ? pressNow(button, { timeout: 5000 }) : button.click({ timeout: 5000 }));
  };
  try {
    if (wearable && land) {
      await land("wearable-buy");
      await pressNow(buyButton(page), { timeout: 5000 });
    } else if (land) await press("land-buy");
    const until = Date.now() + PAGE_MS;
    while (Date.now() < until) {
      const request = wallet.wanted[start];
      if (request) {
        await request.answered;
        const why = requestFailure(request.asked, repriced);
        s.note(why);
        await page.waitForTimeout(500);
        throw new Error(why);
      }
      const { available, warning, words } = await screen(page);
      const go = nextAction(available, pressed);
      if (go === approve) {
        await press(go);
      } else if (warning || /This listing could not be read\. It may have been sold or cancelled\./i.test(words)) {
        const reason = warning || words;
        if (!ended(reason, repriced)) throw new Error((repriced ? priceMissing : "The Shop did not explain that the listing ended") + ". " + reason);
        if (go && !repriced) throw new Error("The purchase is still offered. " + reason);
        return "No wallet request. " + reason;
      } else if (go) {
        await press(go);
      } else {
        await page.waitForTimeout(100);
      }
    }
    throw new Error(repriced ? priceMissing : "The Shop did not explain why the listing cannot be bought");
  } finally {
    try {
      const history = await screens.evaluate(stop => stop());
      for (const [i, words] of history.entries()) s.note("Screen " + (i + 1) + "\n" + maskAddresses(words));
    } finally { await screens.dispose(); }
  }
}

const same = (value: unknown, want: string) => String(value).toLowerCase() === want.toLowerCase();
const one = parseEther("1");
const variants = [
  ["n", "reload", true], ["o", "reload", false],
  ["p", "visitor", true], ["q", "visitor", false],
  ["r", "cancel", true], ["s", "cancel", false],
] as const;
type Action = (typeof variants)[number][1];
type Listing = { token: Token; block: bigint; signature: Hex };

export function blocksAtPress(id: string, action: string, index: number | null | undefined, head: bigint, receipt: bigint) {
  const line = `${id} • press ${action} • LAND index ${index ?? "unavailable"} • chain ${head} • receipt ${receipt}`;
  if (index == null || BigInt(index) >= receipt || head < receipt) throw new Waiting("The index must still be behind. " + line);
  return line;
}

/** The local seed supplies only the receipt hash. Read the actual call for the parcel and listing. */
export function listingFrom(input: Hex, seller: Hex, cancel: boolean, contract: Hex = SEPOLIA_LAND) {
  const call = decodeFunctionData({ abi: CALLS, data: input });
  if (call.functionName !== (cancel ? "cancelSignature" : "accept")) throw new Waiting("The seed transaction is for a different action");
  const trades = call.args[0];
  const trade = trades[0];
  const nft = trade?.sent[0], mana = trade?.received[0];
  if (!trade || trades.length !== 1 || !same(trade.signer, seller) || trade.sent.length !== 1 || trade.received.length !== 1 ||
      !nft || nft.assetType !== 3n || !same(nft.contractAddress, contract) ||
      !mana || mana.assetType !== 1n || !same(mana.contractAddress, SEPOLIA.mana) || mana.value !== one)
    throw new Waiting("A single signed listing of the expected asset from A for 1 MANA is needed");
  return { token: { contract, tokenId: String(nft.value) }, signature: trade.signature };
}

async function initial(c: Context, buyer: Person, hash: Hex, action: Action, allowed: boolean, contract: Hex = SEPOLIA_LAND): Promise<Listing> {
  const { chain, a, b } = c;
  if (c.gas || !buyer.wallet.holds || chain.chain.id !== SEPOLIA.chain.id || !await loopbackAnvil(chain, SEPOLIA.chain.id))
    throw new Error("This purchase requires a held wallet on local Sepolia");
  const [receipt, tx] = await Promise.all([chain.getTransactionReceipt({ hash }), chain.getTransaction({ hash })]);
  const cancel = action === "cancel";
  if (receipt.status !== "success" || !same(tx.from, cancel ? a.address : b.address) || !same(tx.to, SEPOLIA.marketplace) ||
      tx.blockHash !== receipt.blockHash || receipt.transactionHash !== hash || tx.value !== 0n)
    throw new Waiting("A successful local receipt for the expected sale or cancellation is needed");
  const { token, signature } = listingFrom(tx.input, a.address, cancel, contract);
  if (!cancel && saleIn([receipt], token, a.address, b.address, SEPOLIA.mana)?.paid !== one)
    throw new Waiting("No transfer of A's LAND to B for 1 MANA in the receipt");
  const [owner, balance, permission] = await Promise.all([
    chain.readContract({ address: contract, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(token.tokenId)] }),
    chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "balanceOf", args: [buyer.address] }),
    chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [buyer.address, SEPOLIA.marketplace] }),
  ]);
  if (!same(owner, cancel ? a.address : b.address) || balance < one || permission !== (allowed ? one : 0n))
    throw new Waiting("Check the token owner, buyer's balance and remaining permission of " + (allowed ? "1" : "0") + " MANA");
  return { token, signature, block: receipt.blockNumber };
}

type Row = { nft?: { owner: string; tokenId: string }; order?: { status: string; price: string; tradeId?: string } };
async function oldOrder(c: Context, listing: Listing) {
  const { contract, tokenId } = listing.token;
  const row = (await shopApi<{ data?: Row[] }>(c.sites, `nfts?contractAddress=${contract}&tokenId=${tokenId}`))?.data?.[0];
  const order = row?.order;
  if (row?.nft?.tokenId !== tokenId || !same(row.nft.owner, c.a.address) || order?.status !== "open" || order.price !== String(one) || !order.tradeId)
    throw new Waiting("The Shop must still show A's old 1 MANA listing on the token");
  const trade = await shopApi<{ data?: { signature?: string } }>(c.sites, "trades/" + encodeURIComponent(order.tradeId));
  if (!same(trade?.data?.signature, listing.signature)) throw new Waiting("The Shop no longer offers the listing in the receipt");
}

function landCase([v, action, allowed]: (typeof variants)[number], receipt?: string): Scenario {
  const id = "UC-25" + v;
  const visitor = action === "visitor", who = visitor ? "C" : "B";
  const title = action === "reload" ? "B tries to buy the parcel again" : visitor ? "C tries to buy the parcel just sold to B" : "B tries to buy the parcel A just took down";
  return {
    id, uc: id, title: "Buy a LAND or an Estate: " + title + (allowed ? " with permission to spend MANA" : " without permission to spend MANA"),
    localOnly: true, unfilmed: true, on: SEPOLIA,
    roles: visitor ? {} : { b: "tries to buy the parcel" }, ...(visitor ? { third: "visits the parcel after B bought it" } : {}),
    async pending(sites, run) {
      if (run.gas || !/^https:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(sites)) return "the local Shop without gas";
      if (!receipt || !/^0x[\da-f]{64}$/i.test(receipt)) return "E2E_LOCAL_LAND_RECEIPT for this case";
      if (visitor && (!run.third || [run.a, run.b].some(a => same(a, run.third!)))) return "a distinct third wallet with MANA";
      return null;
    },
    steps(c) {
      const buyer = visitor ? c.third! : c.b;
      let listing!: Listing;
      return [{
        name: `The local receipt confirms ${action === "cancel" ? "A cancelled the listing" : "B bought the LAND"}. ${who} has ${allowed ? "1" : "0"} MANA authorized`,
        actor: who, part: "given", async run(s) {
          listing = await initial(c, buyer, receipt!.toLowerCase() as Hex, action, allowed);
          s.note(`LAND #${listing.token.tokenId}. Receipt ${receipt} at block ${listing.block}.`);
          await oldOrder(c, listing);
        },
      }, {
        name: `${who} ${action === "reload" ? "reloads" : "opens"} the LAND page while it still offers Buy with MANA`,
        actor: who, part: "when", async run(s) {
          const { page } = buyer;
          await page.goto(tokenUrl(c.sites, listing.token));
          const buy = page.getByTestId("land-buy");
          await buy.waitFor({ timeout: PAGE_MS });
          if (action === "reload") {
            s.note("Before reload\n" + maskAddresses(await page.getByTestId("land-sale-box").innerText()));
            await page.reload({ waitUntil: "domcontentloaded" });
            await buy.waitFor({ timeout: PAGE_MS });
          }
          const words = await page.getByTestId("land-sale-box").innerText();
          s.note(maskAddresses(words));
          if (!/^Buy with MANA$/i.test((await buy.innerText()).trim()) || (await page.getByTestId("land-price").innerText()).match(/\d[\d.,]*/)?.[0] !== "1")
            throw new Waiting("The old 1 MANA Buy button must still be visible");
        },
      }, {
        name: `${who} presses Buy and Authorize if offered. The Shop explains why the sale ended before asking the wallet`,
        actor: who, part: "then", run: s => tryOldPurchase(buyer, s, false, async actionId => {
          await oldOrder(c, listing);
          const [index, head] = await Promise.all([landReadTo(c.sites), c.chain.getBlockNumber({ cacheTime: 0 })]);
          const line = blocksAtPress(id, actionId, index, head, listing.block);
          s.note(line);
          console.log(line);
        }),
      }];
    },
  };
}

export function cancelledWearable(receipt?: string, port?: string, token?: string): Scenario {
  const id = "UC-43j";
  const ready = () => receipt && /^0x[\da-f]{64}$/i.test(receipt) && port && /^[1-9]\d{0,4}$/.test(port) && Number(port) < 65536 &&
    token && /^[\w-]{32,}$/.test(token);
  return {
    id, uc: id, title: "An Ethereum wearable: buy just after A takes it down, with MANA authorized",
    localOnly: true, unfilmed: true, on: SEPOLIA, roles: { b: "tries to buy A's wearable" },
    async pending(sites, run) {
      return !run.gas && /^https:\/\/127\.0\.0\.1(:\d+)?$/.test(sites) && ready() ? null :
        "The local Shop without gas, the cancellation receipt and the Sepolia trade cursor";
    },
    steps(c) {
      let listing!: Listing;
      return [{
        name: "A's local cancellation is mined and B has 1 MANA authorized", part: "given", actor: "Chain",
        async run(s) {
          if (!ready() || !/^https:\/\/127\.0\.0\.1(:\d+)?$/.test(c.sites)) throw new Waiting("Local receipt and trade cursor required");
          listing = await initial(c, c.b, receipt!.toLowerCase() as Hex, "cancel", true, SEPOLIA_MASKS);
          await oldOrder(c, listing);
          s.note("Wearable #" + listing.token.tokenId + ". A cancelled at block " + listing.block + ".");
        },
      }, {
        name: "B opens the wearable while the Shop still offers it for 1 MANA", part: "when", actor: "B",
        async run(s) {
          const { page } = c.b;
          await page.goto(tokenUrl(c.sites, listing.token));
          await buyButton(page).waitFor({ timeout: PAGE_MS });
          const shown = await page.getByTestId("item-price").innerText();
          if (priceIn(shown) !== 1) throw new Waiting("B must still see the cancelled 1 MANA listing");
          s.note(maskAddresses(shown + " " + await buyButton(page).innerText()));
        },
      }, {
        name: "B presses Buy and Authorize if offered. The Shop explains why the sale ended before asking the wallet",
        part: "then", actor: "B", run: s => tryOldPurchase(c.b, s, false, async action => {
          await oldOrder(c, listing);
          const [response, head] = await Promise.all([
            fetch("http://127.0.0.1:" + port + "/status", { redirect: "error", cache: "no-store",
              headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(5000) }),
            c.chain.getBlockNumber({ cacheTime: 0 }),
          ]);
          const { caseId, lastBlock, foldedBlock } = await response.json() as { caseId: string; lastBlock: number; foldedBlock: number };
          if (!response.ok || caseId !== id || ![lastBlock, foldedBlock].every(n => Number.isSafeInteger(n) && n >= 0))
            throw new Waiting("The Sepolia trade index could not be checked");
          const line = id + " • press " + action + " • trade index " + lastBlock + ", folded " + foldedBlock +
            " • chain " + head + " • receipt " + listing.block;
          s.note(line);
          console.log(line);
          if (BigInt(Math.max(lastBlock, foldedBlock)) >= listing.block || head < listing.block)
            throw new Waiting("The trade index must still be behind. " + line);
        }, true),
      }];
    },
  };
}

export const LAGGING_LAND = variants.map(v => landCase(v));
export function withReceipt(s: Scenario, receipt?: string, wearable?: string, port?: string, token?: string) {
  if (s.id === "UC-43j") return cancelledWearable(wearable, port, token);
  const variant = variants.find(([v]) => s.id === "UC-25" + v);
  return variant ? landCase(variant, receipt) : s;
}
