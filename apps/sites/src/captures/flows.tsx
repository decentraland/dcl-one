// The buy flows Sites' capture page mounts: each one the real item or token route for one buyer (scenario.tsx), walked
// through real input by library/ui's capture runner. Their `shows` are the texts the page renders, as drawn (CSS case).
import type { CaptureAnswer, CaptureFlowInfo } from "../../../../library/ui/captures/flow";
import { BOOK, serverOffer, storeMint, TOKEN } from "@shop/payment/fixtures";
import { tokenAsset } from "@shop/model/asset";
import { evmAddress } from "@shop/model/address";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { manaFromWhole } from "@shop/model/money";
import { withCreditsOutage } from "@/features/shop/detail/fixtures";
import { batchAuthorization, type FakeHandlers } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { COLLECTION, ITEM_ID, TOKEN_ID, tokenNft, type CatalogAnswers } from "@/features/shop/discovery/fixtures";
import type { OfferSource } from "@shop/checkout/offer-source";
import type { PurchaseOffer } from "@shop/model/purchase";
import type { Session } from "@shop/model/settlement";
import type { BuyScenario } from "./scenario";

export type BuyFlow = CaptureFlowInfo & { scenario: () => BuyScenario };

/** What the page reads straight from its own origin, answered as a node with nothing more to say would. */
const READS: CaptureAnswer[] = [
  // The item's photos from the camera reel: none, so the page draws no reel.
  { path: "/camera-reel/api/wearables/*", body: { images: [] } },
  // Creator faces: none, so each creator shows the default face.
  { path: "/shop-api/v1/profiles/faces", body: [] },
  { path: "/lambdas/profiles", body: [] },
  { path: "/lambdas/profile/*", body: { avatars: [] } },
  { path: "/content/entities/active", body: [] },
];

// A dialog of the page's own (role) or a native one.
const DIALOG = '[role="dialog"], dialog';
const ITEM_PAGE = `/shop/item/${COLLECTION}/${ITEM_ID}`;
const TOKEN_PAGE = `/shop/token/${COLLECTION}/${TOKEN_ID}`;

/** Ethereum's legacy marketplace, the one contract the Shop executes an Ethereum order on. */
const ETHEREUM_LEGACY = { ...BOOK.ethLegacy, contract: evmAddress(LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address) };

/** Token 42 as the NFT index answers it on Ethereum, on an order of Ethereum's legacy marketplace at 12 MANA. */
const ETHEREUM_TOKEN: CatalogAnswers = {
  "/v1/sales": { data: [], total: 0 },
  "/v1/nfts": (url: URL) => {
    if (!url.searchParams.get("tokenId") || url.searchParams.get("owner")) return { data: [], total: 0 };
    const row = tokenNft();
    const order = { id: "order-ethereum-42", marketplaceAddress: ETHEREUM_LEGACY.contract, price: (12n * MANA).toString(), chainId: CHAIN.ETHEREUM, tradeId: null, owner: row.nft.owner };
    return { data: [{ ...row, nft: { ...row.nft, chainId: CHAIN.ETHEREUM, network: "ETHEREUM" }, order }], total: 1 };
  },
};

/** The node's offer for that order: MANA alone, on Ethereum, the buyer's own executeOrder. */
function ethereumOrder(session: Session): PurchaseOffer {
  const asset = tokenAsset(CHAIN.ETHEREUM, BOOK.collection, TOKEN);
  return serverOffer({ asset, kind: "wearable", sale: "secondary", price: { manaWei: manaFromWhole(12) }, venues: { mana: ETHEREUM_LEGACY }, call: { kind: "one", asset } }, session);
}

const MANA = 10n ** 18n;

/** The server's offer for the asking buyer, for every line asked. */
function offering(build: (session: Session) => PurchaseOffer | null): OfferSource {
  return async (queries, session) => Object.fromEntries(queries.map((query) => [query.key, build(session)]));
}

/** The same offer at a higher price: 20 cents more in Credits, 0.1 MANA more. */
function repriced(offer: PurchaseOffer): PurchaseOffer {
  return {
    ...offer,
    quotes: offer.quotes.map((quote) =>
      quote.method === "credits" ? { ...quote, quoted: (quote.quoted + 20) as typeof quote.quoted } : { ...quote, amount: (quote.amount + MANA / 10n) as typeof quote.amount },
    ),
  };
}

/** The node's credit for a split's Credits part: the part's cents, worth 1 MANA, as CombinedBuy's tests answer it. */
const creditPart: NonNullable<FakeHandlers["authorizeCredit"]> = ({ body }) => {
  const cents = (body as { creditsCents: number }).creditsCents;
  const one = batchAuthorization([{ usdPriceCents: cents }]);
  return { ...one, credit: { ...one.credit, amount: MANA.toString(), availableAmount: MANA.toString() }, maxCreditedValue: MANA.toString(), usdCents: cents };
};
/** A MANA purchase of the store item: the store approved to take the MANA, then the store's sale, both relayed on Polygon. */
const MANA_SALE = {
  node: [],
  receipts: ["success", "success"],
  relayed: ["approve 0x214f…75ae", "buy 0x0000…c011 #7"],
  wallet: ["sign on 137", "sign on 137"],
};
/** A Credits purchase of the store item: authorized by the node, signed on Polygon, relayed as the Credits paying the store. */
const CREDITS_SALE = {
  node: ["authorizeCreditBatch", "reportCreditSubmission"],
  receipts: ["success"],
  relayed: ["useCredits → buy 0x0000…c011 #7"],
  wallet: ["sign on 137"],
};
const OPEN = { id: "item", title: "The item page", shows: ["Nacho Hat"] };
const TOKEN_OPEN = { id: "token", title: "The token page", shows: ["Nacho Hat #42"] };
/**
 * The page's Buy, where the buyer sees it: the payment panel's, or on a phone the bar pinned to the bottom while the
 * panel's buttons are below the fold (the scope is the last of the two drawn; the bar is hidden on a desktop).
 */
const BUY_NOW = { click: { role: "button", name: { pattern: "^buy", flags: "i" }, within: '[data-testid="payment-panel"], [data-testid="buy-bar"]' } } as const;

export const FLOWS: BuyFlow[] = [
  {
    id: "shop/buy/polygon-web2-credits",
    title: "An email account buys a Polygon item with Credits",
    answers: READS,
    effects: CREDITS_SALE,
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), holds: ["relay"] }),
    steps: [
      OPEN,
      { id: "dialog", title: "Buy opens the dialog", act: BUY_NOW, shows: ["Buy Item"], within: DIALOG },
      { id: "processing", title: "Buy sends it", act: { click: { role: "button", name: "BUY", within: DIALOG } }, shows: ["Completing your purchase…"], within: DIALOG, release: "relay" },
      { id: "complete", title: "The purchase completes", shows: ["Purchase complete!"], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/polygon-signed-out",
    title: "A visitor who is not signed in presses Buy",
    answers: READS,
    effects: { node: [], receipts: [], relayed: [], wallet: [] },
    scenario: () => ({ session: "signedOut", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)) }),
    steps: [OPEN, { id: "sign-in", title: "Buy asks them to sign in", act: BUY_NOW, shows: ["Nacho Hat"], handoff: "host:sign-in" }],
  },
  {
    id: "shop/buy/polygon-web2-short",
    title: "An email account short on Credits buys a pack first",
    answers: READS,
    effects: { node: ["createPackOrder"], receipts: [], relayed: [], wallet: [] },
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), checkout: { balanceCents: 50 } }),
    steps: [
      OPEN,
      { id: "packs", title: "Buy shows the shortfall and the packs", act: BUY_NOW, shows: ["Buy Credits and Item", "Insufficient Funds."], within: DIALOG },
      { id: "pack", title: "They pick a pack", act: { click: { role: "button", name: { pattern: "^100", flags: "i" }, within: DIALOG } }, shows: ["$11.99"], within: DIALOG },
      { id: "card", title: "Buy goes to pay by card", act: { click: { role: "button", name: { pattern: "^buy$", flags: "i" }, within: DIALOG } }, shows: ["Buy Credits and Item"], within: DIALOG, handoff: "https://checkout.stripe.com/c/pay/demo" },
    ],
  },
  {
    id: "shop/buy/polygon-web2-mana",
    title: "An email account holding MANA pays with MANA",
    answers: READS,
    effects: MANA_SALE,
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), mana: { 137: 100n * MANA }, holds: ["relay"] }),
    steps: [
      OPEN,
      { id: "method", title: "Buy asks how to pay", act: BUY_NOW, shows: ["Choose your payment method"], within: DIALOG },
      { id: "mana", title: "They pick MANA", act: { click: { role: "checkbox", name: { pattern: "^polygon mana", flags: "i" }, within: DIALOG } }, shows: ["Polygon MANA"], within: DIALOG },
      { id: "approve", title: "Buy asks to approve the MANA", act: { click: { role: "button", name: { pattern: "^buy$", flags: "i" }, within: DIALOG } }, shows: ["Approve MANA spending", "CollectionStore"], within: DIALOG },
      { id: "approving", title: "Approve sends the approval", act: { click: { role: "button", name: { pattern: "^approve$", flags: "i" }, within: DIALOG } }, shows: ["Confirm in your wallet…"], within: DIALOG, release: "relay" },
      { id: "processing", title: "The sale is sent", shows: ["Completing your purchase…"], within: DIALOG, release: "relay" },
      { id: "complete", title: "The purchase completes", shows: ["Purchase complete!"], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/polygon-web3-credits",
    title: "A wallet holding MANA pays with Credits",
    answers: READS,
    effects: CREDITS_SALE,
    scenario: () => ({ session: "web3", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), mana: { 137: 100n * MANA }, holds: ["wallet"] }),
    steps: [
      OPEN,
      { id: "method", title: "Buy asks how to pay, Credits first", act: BUY_NOW, shows: ["Choose your payment method"], within: DIALOG },
      { id: "signing", title: "Buy asks the wallet to sign", act: { click: { role: "button", name: { pattern: "^buy$", flags: "i" }, within: DIALOG } }, shows: ["Completing your purchase…"], within: DIALOG, release: "wallet" },
      { id: "complete", title: "The purchase completes", shows: ["Purchase complete!"], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/polygon-web3-mana",
    title: "A wallet pays with MANA",
    answers: READS,
    effects: MANA_SALE,
    scenario: () => ({ session: "web3", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), mana: { 137: 100n * MANA }, holds: ["wallet"] }),
    steps: [
      OPEN,
      { id: "method", title: "Buy asks how to pay", act: BUY_NOW, shows: ["Choose your payment method"], within: DIALOG },
      { id: "mana", title: "They pick MANA", act: { click: { role: "checkbox", name: { pattern: "^polygon mana", flags: "i" }, within: DIALOG } }, shows: ["Polygon MANA"], within: DIALOG },
      { id: "approve", title: "Buy asks to approve the MANA", act: { click: { role: "button", name: { pattern: "^buy$", flags: "i" }, within: DIALOG } }, shows: ["Approve MANA spending", "CollectionStore"], within: DIALOG },
      { id: "approving", title: "Approve asks the wallet", act: { click: { role: "button", name: { pattern: "^approve$", flags: "i" }, within: DIALOG } }, shows: ["Confirm in your wallet…"], within: DIALOG, release: "wallet" },
      { id: "signing", title: "The wallet signs the sale", shows: ["Completing your purchase…"], within: DIALOG, release: "wallet" },
      { id: "complete", title: "The purchase completes", shows: ["Purchase complete!"], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/polygon-web3-split",
    title: "A wallet short on Credits pays the rest with MANA",
    answers: READS,
    effects: { node: ["authorizeCredit", "reportCreditSubmission"], receipts: ["success", "success"], relayed: ["approve 0x8b3a…8cc5", "useCredits → buy 0x0000…c011 #7"], wallet: ["sign on 137", "sign on 137"] },
    scenario: () => ({ session: "web3", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), mana: { 137: 100n * MANA }, checkout: { balanceCents: 50, handlers: { authorizeCredit: creditPart } }, flags: ["dapps-shop-credits-mana-split"], holds: ["wallet"] }),
    steps: [
      OPEN,
      { id: "method", title: "Buy offers the Credits with MANA for the rest", act: BUY_NOW, shows: ["Choose your payment method"], within: DIALOG },
      { id: "approve", title: "Buy asks to approve the MANA", act: { click: { role: "button", name: { pattern: "^buy$", flags: "i" }, within: DIALOG } }, shows: ["Approve MANA spending", "CreditsManager"], within: DIALOG },
      { id: "approving", title: "Approve asks the wallet", act: { click: { role: "button", name: { pattern: "^approve$", flags: "i" }, within: DIALOG } }, shows: ["Confirm in your wallet…"], within: DIALOG, release: "wallet" },
      { id: "signing", title: "The wallet signs the sale", shows: ["Completing your purchase…"], within: DIALOG, release: "wallet" },
      { id: "complete", title: "The purchase completes", shows: ["Purchase complete!"], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/polygon-reverted",
    title: "The sale is mined and reverts",
    answers: READS,
    effects: { ...CREDITS_SALE, node: ["authorizeCreditBatch", "reportCreditSubmission", "cancelCreditAuthorizations"], receipts: ["reverted"] },
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), checkout: { confirm: "reverted" }, holds: ["relay"] }),
    steps: [
      OPEN,
      { id: "dialog", title: "Buy opens the dialog", act: BUY_NOW, shows: ["Buy Item"], within: DIALOG },
      { id: "processing", title: "Buy sends it", act: { click: { role: "button", name: { pattern: "^buy$", flags: "i" }, within: DIALOG } }, shows: ["Completing your purchase…"], within: DIALOG, release: "relay" },
      { id: "failed", title: "The dialog says it failed", shows: ["Oops! Something went wrong"], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/polygon-relay-down",
    title: "The relay cannot be reached: the purchase may have gone out, so it waits",
    answers: READS,
    effects: { node: ["authorizeCreditBatch"], receipts: [], relayed: ["useCredits → buy 0x0000…c011 #7"], wallet: ["sign on 137"] },
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), checkout: { relay: "down" } }),
    steps: [
      OPEN,
      { id: "dialog", title: "Buy opens the dialog", act: BUY_NOW, shows: ["Buy Item"], within: DIALOG },
      { id: "pending", title: "Buy says it is still being confirmed", act: { click: { role: "button", name: { pattern: "^buy$", flags: "i" }, within: DIALOG } }, shows: ["Your purchase is still being confirmed."], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/polygon-repriced",
    title: "The price changed since the page showed it",
    answers: READS,
    effects: { node: [], receipts: [], relayed: [], wallet: [] },
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), checked: offering((s) => repriced(storeMint(s))) }),
    steps: [OPEN, { id: "notice", title: "Buy shows the new price to agree to", act: BUY_NOW, shows: ["The price for this item changed while you were here."], within: DIALOG }],
  },
  {
    id: "shop/buy/polygon-sold",
    title: "The item sold out since the page showed it",
    answers: READS,
    effects: { node: [], receipts: [], relayed: [], wallet: [] },
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => storeMint(s)), checked: offering(() => null) }),
    steps: [OPEN, { id: "gone", title: "Buy says it is gone", act: BUY_NOW, shows: ["This item is no longer available."], within: DIALOG }],
  },
  {
    id: "shop/buy/polygon-outage",
    title: "The Credits price cannot be checked",
    answers: READS,
    effects: { node: [], receipts: [], relayed: [], wallet: [] },
    scenario: () => ({ session: "web2", entry: ITEM_PAGE, offers: offering((s) => withCreditsOutage(storeMint(s))) }),
    steps: [OPEN, { id: "unpriced", title: "Buy says prices can't be checked", act: BUY_NOW, shows: ["Prices can't be checked right now."], within: DIALOG }],
  },
  {
    id: "shop/buy/ethereum-web3",
    title: "A wallet on Ethereum buys a token on Ethereum's legacy marketplace",
    answers: READS,
    effects: { node: [], receipts: ["success", "success"], relayed: [], wallet: ["send approve 0x8e56…d539 on 1", "send executeOrder 0x0000…c011 #42 on 1"] },
    scenario: () => ({ session: "web3", entry: TOKEN_PAGE, offers: offering(ethereumOrder), catalog: ETHEREUM_TOKEN, mana: { 1: 100n * MANA }, declared: { marketplaceFeatures: true }, checkout: { walletChainId: CHAIN.ETHEREUM }, holds: ["wallet"] }),
    steps: [
      TOKEN_OPEN,
      { id: "review", title: "Buy opens the order's review", act: BUY_NOW, shows: ["Buy Nacho Hat", "Ethereum"], within: DIALOG },
      { id: "approving", title: "Buy asks the wallet to approve the MANA", act: { click: { role: "button", name: { pattern: "^buy for 12 mana$", flags: "i" }, within: DIALOG } }, shows: ["Allow the marketplace to use your MANA in your wallet…"], within: DIALOG, release: "wallet" },
      { id: "confirming", title: "Then to send the purchase", shows: ["Confirm the purchase in your wallet…"], within: DIALOG, release: "wallet" },
      { id: "complete", title: "The purchase completes", shows: ["Purchase complete. Nacho Hat is on its way to your wallet."], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/ethereum-other-network",
    title: "A wallet on Polygon is asked to switch to Ethereum",
    answers: READS,
    effects: { node: [], receipts: [], relayed: [], wallet: ["switch to 1"] },
    scenario: () => ({ session: "web3", entry: TOKEN_PAGE, offers: offering(ethereumOrder), catalog: ETHEREUM_TOKEN, mana: { 1: 100n * MANA }, declared: { marketplaceFeatures: true }, checkout: { walletChainId: CHAIN.POLYGON } }),
    steps: [
      TOKEN_OPEN,
      { id: "review", title: "Buy says the wallet is on another network", act: BUY_NOW, shows: ["Your wallet is on Polygon. This purchase runs on Ethereum."], within: DIALOG },
      { id: "switched", title: "Switching to Ethereum lets them buy", act: { click: { role: "button", name: { pattern: "^switch to ethereum$", flags: "i" }, within: DIALOG } }, shows: ["Paid with"], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/ethereum-declined",
    title: "The wallet rejects the approval",
    answers: READS,
    effects: { node: [], receipts: [], relayed: [], wallet: ["send approve 0x8e56…d539 on 1"] },
    scenario: () => ({ session: "web3", entry: TOKEN_PAGE, offers: offering(ethereumOrder), catalog: ETHEREUM_TOKEN, mana: { 1: 100n * MANA }, declared: { marketplaceFeatures: true }, checkout: { walletChainId: CHAIN.ETHEREUM }, declines: true }),
    steps: [
      TOKEN_OPEN,
      { id: "review", title: "Buy opens the order's review", act: BUY_NOW, shows: ["Buy Nacho Hat"], within: DIALOG },
      { id: "declined", title: "Buy, and the wallet says no: nothing was bought", act: { click: { role: "button", name: { pattern: "^buy for 12 mana$", flags: "i" }, within: DIALOG } }, shows: ["You cancelled the request in your wallet. Nothing was bought."], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/ethereum-reverted",
    title: "The purchase is mined and reverts",
    answers: READS,
    effects: { node: [], receipts: ["success", "reverted"], relayed: [], wallet: ["send approve 0x8e56…d539 on 1", "send executeOrder 0x0000…c011 #42 on 1"] },
    scenario: () => ({ session: "web3", entry: TOKEN_PAGE, offers: offering(ethereumOrder), catalog: ETHEREUM_TOKEN, mana: { 1: 100n * MANA }, declared: { marketplaceFeatures: true }, checkout: { walletChainId: CHAIN.ETHEREUM }, mined: ["success", "reverted"] }),
    steps: [
      TOKEN_OPEN,
      { id: "review", title: "Buy opens the order's review", act: BUY_NOW, shows: ["Buy Nacho Hat"], within: DIALOG },
      { id: "failed", title: "Buy, and the sale reverts on chain: nothing was bought", act: { click: { role: "button", name: { pattern: "^buy for 12 mana$", flags: "i" }, within: DIALOG } }, shows: ["The purchase failed on-chain: the listing may have been sold or cancelled. Nothing was bought."], within: DIALOG },
    ],
  },
  {
    id: "shop/buy/ethereum-web2",
    title: "An email account on a token for sale on Ethereum",
    answers: READS,
    effects: { node: [], receipts: [], relayed: [], wallet: [] },
    scenario: () => ({ session: "web2", entry: TOKEN_PAGE, offers: offering(ethereumOrder), catalog: ETHEREUM_TOKEN, mana: { 137: 100n * MANA }, declared: { marketplaceFeatures: true } }),
    steps: [
      TOKEN_OPEN,
      { id: "guide", title: "Buy says what buying on Ethereum takes", act: BUY_NOW, shows: ["Some ETH on Ethereum, to pay the network fee (gas)"], within: DIALOG },
    ],
  },
];
