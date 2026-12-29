// The catalogue's areas on Ethereum, so on Sepolia here: LAND and Estates, and NAMEs. Each goes as far as it can with the
// site's own LAND and NAMEs, and what needs money or a LAND of ours on Sepolia waits.
import { encodeFunctionData, formatEther, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { passLogin, switchNetwork } from "./actor.mts";
import { byEmail, INBOX, later, manaPermission, mustSay, TWO_DAYS, variants, waits, type Variant } from "./case.mts";
import { named } from "./chain.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MASKS, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import { givenBack, hasLeft, permitMana } from "./direct.mts";
import type { Asks, Stops, StepTools } from "./evidence.mts";
import { fundsOf } from "./funding.mts";
import { allowsMarketplace, COPIES, holds, offered, onSale, sale, sellPermission, type Pages } from "./given.mts";
import { buyLand, cantBuyLand, canBuyLand, cantRent, canRent, changesRental, claimsLand, ESTATES, holderOf, isLocked, isRentedOut, manages, ON_ESTATE, ON_LAND, opensLand, opensRental, overRentals, ownsEstate, ownsLand, paysOnEthereum, paysRental, picksPeriod, rentButton, rentalsPermission, rentedAfter, rentsItOut, rentsItOutAgain, reviewsRental, seesItsCount, stopsRentingOut, wasRented } from "./land.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { accepted, landReceived, noOffersLeft, notified, listedAt, notForSale, ownedAfter, PAGE_MS, siteCaughtUp, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { acceptOffer, appears, buyButton, cancelOffer, finishSending, freeToken, idleToken, listToken, makeOffer, ownerAction, removeListing, sendTo, shopApi, text, tokenUrl, type ResaleRow, type Token } from "./shop.mts";
import { onlyOf, showRental, stagedRental, type StagedRental } from "./staged.mts";
import { seesAllowance, seesNoCoins, stage } from "./stage.mts";
import { accepts, cancels, claimsBack, either, letsSell, letsSpendMana, rents, rentsOut, signs, stopsMana, stopsRenting, transfers, type Period } from "./stops.mts";

const LAND_BY_EMAIL = `${INBOX}, and that account's own ETH, MANA and LAND on Sepolia`;
const BY_SOCIAL = "a social account the tests can use, with its own ETH and MANA on Sepolia";
const NAME = "a NAME of our own on Sepolia";
const WEARABLE = "a wearable of our own on Sepolia, where nobody sells one";
const ESTATE = "Sepolia's Estate registry, which has no fingerprint V2 yet: the Shop needs it to sell or rent an Estate";

type Land = { row: ResaleRow; size: number | null; estate: string | null };
const itsToken = (l: Land): Token => ({ contract: l.row.nft.contractAddress, tokenId: l.row.nft.tokenId });
/** A LAND of the site that `fits`, as it is there today. */
const findLand = async (c: Context, query: string, what: string, fits: (l: Land) => boolean): Promise<Land> => {
  type Row = ResaleRow & { nft: { data?: { parcel?: { estate: { name?: string } | null }; estate?: { size: number } } } };
  const found = ((await shopApi<{ data?: Row[] }>(c.sites, `nfts?${query}`))?.data ?? []).map((row) => ({ row, size: row.nft.data?.estate?.size ?? null, estate: row.nft.data?.parcel?.estate ? row.nft.data.parcel.estate.name || "an Estate" : null })).find(fits);
  if (!found) throw new Error(`the site has no ${what} today`);
  return found;
};
const PARCELS_ON_SALE = "category=parcel&isOnSale=true&first=20";
const priceOf = (l: Land) => `${Number(BigInt(l.row.order!.price) / 10n ** 18n)} MANA`;
/** The page has another one beside its list of offers. */
const offerButton = (x: Person) => x.page.getByTestId("land-sale-box").getByTestId("make-offer");
/** `dear`: one that costs more than all the MANA it holds there. */
const onSaleLand = (c: Context, x: Person, got: (l: Land) => void, dear = false): Step => ({
  name: `${x.name} opens a LAND that is on sale${dear ? ", for more MANA than it holds" : ""}`, part: "given",
  actor: x.name,
  async run() {
    const holds = dear ? (await fundsOf(c.chain, x.address)).mana : 0n;
    const land = await findLand(c, PARCELS_ON_SALE, dear ? "LAND on sale for so much" : "LAND on sale", (l) => !!l.row.order && BigInt(l.row.order.price) > holds);
    got(land);
    await opensLand(c, x, itsToken(land));
    await x.page.getByTestId("land-buy").waitFor({ timeout: PAGE_MS });
    return `${priceOf(land)}, at ${await text(x.page, "land-price")}`;
  },
});
const purchaseOf = (x: Person) => x.page.getByTestId("land-trade-buy");
/** Buy with MANA, up to the purchase's own button. */
const opensPurchase = (x: Person): Step => ({
  name: `${x.name} presses Buy with MANA`, part: "when",
  actor: x.name,
  async run(s) {
    await x.page.getByTestId("land-buy").click();
    await appears(x.page, s, purchaseOf(x).getByTestId("order-buy"));
  },
});
const shortOfMana = (x: Person): Step => ({
  name: `${x.name} has too little MANA there, and can't buy it`, part: "then",
  actor: x.name,
  async run() {
    const dialog = purchaseOf(x);
    await dialog.getByText(/doesn't cover this price|enough MANA/).first().waitFor({ timeout: PAGE_MS });
    if (await dialog.getByTestId("order-buy").isEnabled()) throw new Error("Buy can be pressed");
    return mustSay((await dialog.innerText()).replace(/\s+/g, " "), /MANA/);
  },
});
/** Lets the marketplace spend its MANA there, for a LAND or an offer of the run's price. */
const paysMarketplace = (c: Context) => letsSpendMana(SEPOLIA.marketplace, c.price, c.price, SEPOLIA);
const STAGED_LISTING = "Staged: A's listing. A signs it for real, for an hour, and only this run's windows see it.";
const STAGED_OFFER = "Staged: B's offer. B signs it for real, for an hour, and only this run's windows see it.";
/** B buys what A has on sale, with the permission for the MANA that it is asked for on the way. */
const buysFromA = (c: Context, holding: typeof ownsLand, pages: Pages, before: Step, asks: Asks, more: (land: () => Token) => Step[] = () => []): Step[] => {
  let land!: Token;
  // Once: a step may read what another one of them set.
  const extra = more(() => land);
  return [
    holding(c, c.a, (t) => (land = t)),
    ...onSale(c, c.a, () => land, c.price, undefined, pages),
    before,
    ...extra.filter((x) => x.part === "given"),
    ...sale(c, { from: c.a, to: c.b }, () => land, {
      name: "B allows the MANA to be spent, and buys it", by: c.b,
      stops: (asked) => (asks as Stops[])[0]!(asked),
      asks: [...asks, (asked) => onlyOf(c.a, land, accepts("listing", [{ asset: land, price: c.price }], true, SEPOLIA))(asked)] as Asks,
      run: (s) => buyLand(c, c.b, land, c.price, s),
    }),
    landReceived(c, c.b, () => land),
    ...extra.filter((x) => x.part === "then"),
  ];
};
const buyer = { b: "buys the LAND" };

/** Why no Estate can be bought on the site: the Shop binds a sale to the parcels that the registry says it has. */
async function estatesOff(sites: string): Promise<string | null> {
  const data = encodeFunctionData({ abi: ESTATES, functionName: "getFingerprintV2", args: [1n] });
  const res = await fetch(`${sites}/rpc/sepolia`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: SEPOLIA_ESTATES, data }, "latest"] }), signal: AbortSignal.timeout(20_000) });
  const { result, error } = (await res.json()) as { result?: string; error?: { message?: string } };
  if (result && result !== "0x") return null;
  if (error && !/revert/i.test(error.message ?? "")) throw new Error(`Sepolia's RPC answers: ${error.message}`);
  return ESTATE;
}
/** An Estate goes with its parcels: how many it has before `steps`, and the same after them. */
const withParcels = (c: Context, estate: () => Token, steps: Step[]): Step[] => {
  let parcels!: bigint;
  const size = () => c.chain.readContract({ address: SEPOLIA_ESTATES, abi: ESTATES, functionName: "getEstateSize", args: [BigInt(estate().tokenId)] });
  return [
    {
      name: "It has parcels", part: "given",
      actor: "Chain",
      async run() {
        parcels = await size();
        if (!parcels) throw new Error("it has none");
        return `It has ${parcels}`;
      },
    },
    ...steps,
    {
      name: "It still has all of its parcels", part: "then",
      actor: "Chain",
      async run() {
        const now = await size();
        if (now !== parcels) throw new Error(`it has ${now}, and it had ${parcels}`);
        return `It has ${now}`;
      },
    },
  ];
};
const BUY_LAND = variants("UC-25", "Buy a LAND or an Estate", [
  {
    v: "a", title: "a parcel, for the first time", roles: buyer, staged: STAGED_LISTING, sends: "both",
    steps: (c) => buysFromA(c, ownsLand, ON_LAND, allowsMarketplace(c, c.b, false, SEPOLIA), [paysMarketplace(c)]),
  },
  {
    v: "b", title: "an Estate", roles: buyer, staged: STAGED_LISTING, sends: "both", pending: estatesOff,
    steps: (c) => buysFromA(c, ownsEstate, ON_ESTATE, allowsMarketplace(c, c.b, false, SEPOLIA), [paysMarketplace(c)], (estate) => withParcels(c, estate, [])),
  },
  {
    v: "c", title: "an earlier, smaller permission for the MANA", roles: buyer, staged: `${STAGED_LISTING} And the permission that B gave before.`, sends: "both",
    steps(c) {
      const half = parseEther(c.price) / 2n;
      return buysFromA(c, ownsLand, ON_LAND, {
        name: `B allowed ${formatEther(half)} MANA, less than it costs`, part: "given",
        actor: c.gas ? "Chain" : "Staged",
        run: () => (c.gas ? permitMana(c, c.b, SEPOLIA.marketplace, half) : seesAllowance(c.b, SEPOLIA.marketplace, half, SEPOLIA)),
      }, [stopsMana(SEPOLIA.marketplace, SEPOLIA), paysMarketplace(c)]);
    },
  },
  {
    v: "d", title: "the wallet is on another network", roles: buyer,
    steps: (c) => [
      {
        name: "B's wallet is on Amoy", part: "given",
        actor: "B",
        run: () => switchNetwork(c.b, AMOY.chain.id).then(() => {}),
      },
      onSaleLand(c, c.b, () => {}),
      {
        name: "B presses Buy with MANA, and moves the wallet to Sepolia", part: "when",
        actor: "B",
        async run(s) {
          await c.b.page.getByTestId("land-buy").click();
          const go = purchaseOf(c.b).getByTestId("order-switch");
          // The purchase shows Buy, off, until it has read the listing and the wallet's network.
          await appears(c.b.page, s, go);
          await s.shot("the wallet is on another network");
          const words = (await go.innerText()).trim();
          await go.click();
          await appears(c.b.page, s, purchaseOf(c.b).getByTestId("order-buy"));
          if (c.b.wallet.chainId() !== SEPOLIA.chain.id) throw new Error(`the wallet is on chain ${c.b.wallet.chainId()}, not on Sepolia`);
          return `The Shop's button says “${words}”`;
        },
      },
      {
        name: "The purchase goes on, on Sepolia", part: "then",
        actor: "B",
        async run() {
          const dialog = purchaseOf(c.b);
          await dialog.getByTestId("order-buy").waitFor({ timeout: PAGE_MS });
          if (await dialog.getByTestId("order-switch").isVisible()) throw new Error("it still asks to change the network");
        },
      },
    ],
  },
  {
    v: "e", title: "not enough MANA", roles: buyer,
    steps: (c) => [onSaleLand(c, c.b, () => {}, true), opensPurchase(c.b), shortOfMana(c.b)],
  },
  {
    v: "f", title: "not enough ETH for the fee", roles: buyer, staged: `${STAGED_LISTING} And B's ETH, which the page sees as none.`,
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...onSale(c, c.a, () => land, c.price, undefined, ON_LAND),
        allowsMarketplace(c, c.b, false, SEPOLIA),
        { name: "B holds the MANA and no ETH", part: "given", actor: "Staged", run: () => seesNoCoins(c.b.page, SEPOLIA) },
        {
          name: "B presses Buy, and the Shop says that it needs ETH, before the wallet is asked", part: "then",
          actor: "B",
          async run(s) {
            await opensLand(c, c.b, land);
            await c.b.page.getByTestId("land-buy").click({ timeout: PAGE_MS });
            const dialog = c.b.page.getByTestId("land-trade-buy");
            const short = dialog.getByTestId("wallet-fee-short");
            await appears(c.b.page, s, short);
            if (await dialog.getByTestId("order-buy").isEnabled()) throw new Error("Buy can be pressed");
            return mustSay((await short.innerText()).replace(/\s+/g, " "), /enough ETH for the network fee/);
          },
        },
      ];
    },
  },
  {
    v: "g", title: "an Estate whose parcels changed, or with none", roles: buyer,
    note: "Staged: the site's answer about one Estate. No Estate on the site is in either state.",
    steps(c) {
      let land!: Land;
      let sale!: ResaleRow["order"];
      let asItIs = async () => {};
      const shows = async (size: number) => {
        await asItIs();
        asItIs = await stage(c.b.page, (url) => url.pathname.endsWith("/v1/nfts") && url.searchParams.get("tokenId") === land.row.nft.tokenId, (answer) => {
          const [row] = answer.data as { nft: { data: { estate: { size: number; parcels: unknown[] } }; activeOrderId?: string }; order: unknown }[];
          if (!row) return answer;
          const parcels = Array.from({ length: size }, (_, n) => ({ x: 55 + (n % 5), y: 35 + Math.floor(n / 5) }));
          Object.assign(row.nft.data.estate, { size, parcels });
          // Put up for sale before the registry's change of May 2026.
          row.order = { ...sale, contractAddress: land.row.nft.contractAddress, tokenId: land.row.nft.tokenId, issuedId: null, createdAt: Date.UTC(2026, 0, 1), updatedAt: Date.UTC(2026, 0, 1) };
          return answer;
        });
      };
      const noBuying = async () => {
        await c.b.page.waitForTimeout(3000);
        if (await c.b.page.getByTestId("land-buy").isVisible()) throw new Error("it can be bought");
      };
      return [
        {
          name: "An Estate of the site, on sale from before the registry changed", part: "given",
          actor: "Staged",
          async run() {
            land = await findLand(c, "category=estate&first=20", "Estate", (l) => !!l.size);
            sale = (await findLand(c, PARCELS_ON_SALE, "LAND on sale", (l) => !!l.row.order)).row.order;
            return `“${land.row.nft.name}”`;
          },
        },
        {
          name: "With 20 parcels, the page says that the seller has to list it again", part: "then",
          actor: "B",
          onFailure: "goes on",
          async run() {
            await shows(20);
            await opensLand(c, c.b, itsToken(land));
            const told = c.b.page.getByText(/This listing is no longer available/);
            await told.first().waitFor({ timeout: PAGE_MS });
            await noBuying();
            return mustSay((await told.first().innerText()).trim(), /needs to recreate it/);
          },
        },
        {
          name: "With no parcels, it can't be bought or get an offer", part: "then",
          actor: "B",
          async run() {
            await shows(0);
            await opensLand(c, c.b, itsToken(land));
            await noBuying();
            const offer = offerButton(c.b);
            await offer.waitFor({ timeout: PAGE_MS });
            if ((await offer.getAttribute("aria-disabled")) !== "true") throw new Error("an offer can be made on it");
            return mustSay((await offer.getAttribute("title")) ?? "", /no parcels/);
          },
        },
      ];
    },
  },
  {
    v: "h", title: "not on sale, or a parcel inside an Estate", roles: { b: "looks at three LANDs" },
    steps: (c) => [
      {
        name: "B's own LAND can be managed, and not bought", part: "then",
        actor: "B",
        onFailure: "goes on",
        async run() {
          const own = await idleToken(c.sites, SEPOLIA_LAND, c.b.address);
          if (!own) throw new Error("B holds none");
          await opensLand(c, c.b, own);
          await c.b.page.getByTestId("land-manage").waitFor({ timeout: PAGE_MS });
          if (await c.b.page.getByTestId("land-buy").or(offerButton(c.b)).first().isVisible()) throw new Error("B can buy it, or make an offer on it");
          return `It is ${named(own)}`;
        },
      },
      {
        name: "A LAND that isn't on sale can't be bought", part: "then",
        actor: "B",
        onFailure: "goes on",
        async run() {
          await opensLand(c, c.b, itsToken(await findLand(c, "category=parcel&first=50", "LAND that isn't on sale", (l) => !l.row.order && !l.estate)));
          await c.b.page.getByTestId("land-not-for-sale").waitFor({ timeout: PAGE_MS });
          if (await c.b.page.getByTestId("land-buy").isVisible()) throw new Error("it can be bought");
          return mustSay(await text(c.b.page, "land-not-for-sale"), /not listed for sale/);
        },
      },
      {
        name: "A parcel inside an Estate can't be bought or get an offer on its own", part: "then",
        actor: "B",
        async run() {
          await opensLand(c, c.b, itsToken(await findLand(c, "category=parcel&first=50", "parcel inside an Estate", (l) => !!l.estate)));
          const offer = offerButton(c.b);
          await offer.waitFor({ timeout: PAGE_MS });
          if (await c.b.page.getByTestId("land-buy").isVisible()) throw new Error("it can be bought");
          if ((await offer.getAttribute("aria-disabled")) !== "true") throw new Error("an offer can be made on it");
          return mustSay((await offer.getAttribute("title")) ?? "", /part of an Estate/);
        },
      },
    ],
  },
  {
    v: "i", title: "signed out", roles: buyer, signedOut: ["b"],
    steps(c) {
      let land!: Land;
      return [
        onSaleLand(c, c.b, (l) => (land = l)),
        {
          name: "B presses Buy with MANA, and signs in", part: "when",
          actor: "B",
          async run(s) {
            await c.b.page.getByTestId("land-buy").click();
            await passLogin(c.b, s);
          },
        },
        {
          name: "B is back on the LAND, and can buy it", part: "then",
          actor: "B",
          async run() {
            await c.b.page.waitForURL((url) => url.pathname.includes(land.row.nft.tokenId), { timeout: PAGE_MS });
            await c.b.page.getByTestId("land-buy").or(c.b.page.getByTestId("land-trade-buy")).first().waitFor({ timeout: PAGE_MS });
            await c.b.page.waitForTimeout(3000);
            return (await c.b.page.getByTestId("land-trade-buy").isVisible()) ? "The purchase opens by itself" : "The purchase waits for another press on Buy with MANA";
          },
        },
      ];
    },
  },
  byEmail("j", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A buys it from its own address, with no wallet window", "A owns it on chain"], "buys the LAND"),
  byEmail("k", "an email account with no ETH", `${INBOX}, and that account's own MANA on Sepolia`, ["A signs in with the code from the email", "The Shop says what is missing, and shows the account's address"], "buys the LAND"),
  {
    v: "l", title: "a LAND that was reported as stolen", roles: { b: "looks at the LAND" }, note: "Staged: the site's answer that the LAND was reported.",
    steps: (c) => [{
      name: "Its page says so, and offers no purchase and no offer", part: "then",
      actor: "B",
      async run() {
        const land = await findLand(c, PARCELS_ON_SALE, "LAND on sale", (l) => !!l.row.order);
        await stage(c.b.page, /\/v1\/reported-tokens\//, (real) => ({ ...real, ok: true, data: { reported: true } }));
        await opensLand(c, c.b, itsToken(land));
        await c.b.page.getByTestId("token-reported").waitFor({ timeout: PAGE_MS });
        const [buy, offer] = [c.b.page.getByTestId("land-buy"), offerButton(c.b)];
        // The two buttons come together, and the one for an offer always does.
        await offer.waitFor({ timeout: PAGE_MS });
        if ((await buy.count()) && (await buy.isEnabled())) throw new Error("the page offers to buy it");
        if ((await offer.getAttribute("aria-disabled")) !== "true") throw new Error("the page offers to make an offer");
        return mustSay(await text(c.b.page, "token-reported"), /reported as stolen/);
      },
    }],
  },
  waits("m", "a social account", BY_SOCIAL, "A signed in with a social account", "A buys a LAND from its own address", "A owns it on chain", { a: "buys the LAND" }),
]);

const sells = { a: "sells the LAND" };
const rentsOutIt = { a: "owns the LAND" };
const NEW_PRICE = "1.5";
const SELL_LAND = variants("UC-26", "Sell a LAND", [
  {
    v: "a", title: "for the first time", roles: sells, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        sellPermission(c, c.a, false, ON_LAND),
        {
          name: "A lists it for sale: a permission with a fee, and a signature", part: "when",
          actor: "A",
          stops: letsSell(SEPOLIA_LAND, true, undefined, SEPOLIA),
          asks: [letsSell(SEPOLIA_LAND, true, undefined, SEPOLIA), (asked) => signs("listing", land, c.price, SEPOLIA)(asked)],
          run: (s) => ON_LAND.list(c, c.a, land, c.price, s),
        },
        canBuyLand(c, c.b, () => land, c.price),
      ];
    },
  },
  {
    v: "b", title: "change the price", roles: sells, staged: STAGED_LISTING, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...onSale(c, c.a, () => land, c.price, undefined, ON_LAND),
        {
          name: "A sets another price, and takes the old listing down first", part: "when",
          actor: "A",
          stops: (asked) => onlyOf(c.a, land, cancels(land, true, SEPOLIA))(asked),
          asks: [(asked) => onlyOf(c.a, land, cancels(land, true, SEPOLIA))(asked), (asked) => signs("listing", land, NEW_PRICE, SEPOLIA)(asked)],
          async run(s) {
            await manages(c, c.a, land, "Selling", "Edit listing", s);
            await listToken(c.a.page, NEW_PRICE, s);
          },
        },
        canBuyLand(c, c.b, () => land, NEW_PRICE),
      ];
    },
  },
  {
    v: "c", title: "take it down", roles: sells, staged: STAGED_LISTING, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...onSale(c, c.a, () => land, c.price, undefined, ON_LAND),
        {
          name: "A takes it down", part: "when",
          actor: "A",
          stops: (asked) => onlyOf(c.a, land, cancels(land, true, SEPOLIA))(asked),
          async run(s) {
            await c.a.page.goto(`${tokenUrl(c.sites, land)}/cancel`);
            await removeListing(c.a.page, s);
          },
        },
        cantBuyLand(c, c.b, () => land),
      ];
    },
  },
  byEmail("d", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A lists it, and takes it down", "It is no longer on sale"], "sells the LAND"),
  byEmail("e", "an email account wants another price", LAND_BY_EMAIL, ["A signs in with the code from the email", "The Shop has it take the listing down first, and list it again", "Only the new price can be bought"], "sells the LAND"),
]);

const LAND_OFFERS = variants("UC-27", "Offers on a LAND", [
  {
    v: "a", title: "make it, and accept it", roles: { a: "owns the LAND", b: "makes the offer" }, staged: STAGED_OFFER, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        {
          name: "B opens the offer, and can't offer more MANA than it has there", part: "given",
          actor: "B",
          async run(s) {
            await opensLand(c, c.b, land);
            await offerButton(c.b).click();
            const amount = c.b.page.getByLabel("Offer amount");
            await appears(c.b.page, s, amount);
            await amount.fill("100000");
            const told = c.b.page.getByRole("dialog").getByText(/enough MANA/).first();
            await told.waitFor({ timeout: PAGE_MS });
            await c.b.page.getByRole("dialog").getByRole("button", { name: "Send offer", disabled: true }).waitFor({ timeout: PAGE_MS });
            return mustSay((await told.innerText()).replace(/\s+/g, " "), /don't have enough MANA/);
          },
        },
        ...offered(c, c.b, c.a, () => land, c.price, { pages: ON_LAND }),
        sellPermission(c, c.a, false, ON_LAND),
        ...sale(c, { from: c.a, to: c.b }, () => land, {
          name: "A accepts it: a permission and the sale, each with its fee", by: c.a,
          stops: letsSell(SEPOLIA_LAND, true, undefined, SEPOLIA),
          asks: [letsSell(SEPOLIA_LAND, true, undefined, SEPOLIA), (asked) => onlyOf(c.b, land, accepts("offer", [{ asset: land, price: c.price }], true, SEPOLIA))(asked)],
          run: (s) => acceptOffer(c.a.page, c.sites, land, c.price, s),
        }),
        notified(c, c.b, "the offer was accepted", accepted(() => land)),
        landReceived(c, c.b, () => land),
      ];
    },
  },
  {
    v: "b", title: "make it, and cancel it", roles: { b: "makes the offer" }, staged: STAGED_OFFER, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...offered(c, c.b, c.a, () => land, c.price, { pages: ON_LAND }),
        {
          name: "B cancels it from My items, and pays the fee", part: "when",
          actor: "B",
          stops: (asked) => onlyOf(c.b, land, cancels(land, true, SEPOLIA))(asked),
          run: (s) => cancelOffer(c.b.page, c.sites, land, s),
        },
        { name: "Nobody can accept it any more", part: "then", actor: "The Shop", run: (s) => noOffersLeft(c, s, land).then(() => {}) },
      ];
    },
  },
  byEmail("c", "an email account makes it", LAND_BY_EMAIL, ["A signs in with the code from the email", "A makes an offer, and cancels it", "It is no longer open"], "makes the offer"),
  byEmail("d", "an email account accepts it", LAND_BY_EMAIL, ["A signs in with the code from the email", "A accepts an offer on its LAND", "The one who made it owns the LAND"], "owns the LAND"),
  byEmail("e", "an email account whose permission is off", LAND_BY_EMAIL, ["A signs in with the code from the email", "A's offer says that it needs its permission again, and A gives it", "The owner can accept it"], "makes the offer"),
  {
    v: "f", title: "signed out", roles: { b: "makes the offer" }, signedOut: ["b"],
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        {
          name: "B presses Make an offer, and signs in", part: "when",
          actor: "B",
          async run(s) {
            await opensLand(c, c.b, land);
            await offerButton(c.b).click();
            const signIn = c.b.page.getByRole("dialog").getByRole("button", { name: /^Sign in$/i });
            // Either the button leads to the sign-in, or the offer's dialog asks for it.
            if (await signIn.waitFor({ timeout: 5000 }).then(() => true, () => false)) await signIn.click();
            await passLogin(c.b, s);
          },
        },
        {
          name: "B is back on the same LAND, and can make it", part: "then",
          actor: "B",
          async run(s) {
            await c.b.page.waitForURL((url) => url.pathname.includes(land.tokenId), { timeout: PAGE_MS });
            const amount = c.b.page.getByLabel("Offer amount");
            // The button is always there: whether it works is what tells.
            return s.wait("the offer to open, or its button to work", async () => {
              if (await amount.isVisible()) return "The offer opens by itself";
              const offer = offerButton(c.b);
              return (await offer.isVisible()) && (await offer.getAttribute("aria-disabled")) !== "true" ? "The offer waits for another press on Make an offer" : undefined;
            }, PAGE_MS);
          },
        },
      ];
    },
  },
]);

const STAGED_RENTAL = "Staged: the LAND's rental. Its signature is made up, and only this run's windows see it.";
const [DAY_AND_WEEK, ANOTHER]: Period[][] = [[{ days: 1, perDay: "1" }, { days: 7, perDay: "1" }], [{ days: 1, perDay: "2" }]];
const RENT_OUT = variants("UC-28", "Rent out a LAND", [
  {
    v: "a", title: "for the first time", roles: rentsOutIt, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        rentalsPermission(c, c.a, false),
        {
          name: "A lets the Rentals contract use it, and signs the price per day and the periods", part: "when",
          actor: "A",
          stops: letsSell(SEPOLIA_LAND, true, SEPOLIA_RENTALS, SEPOLIA),
          asks: [letsSell(SEPOLIA_LAND, true, SEPOLIA_RENTALS, SEPOLIA), (asked) => rentsOut(land, DAY_AND_WEEK!)(asked)],
          run: (s) => rentsItOut(c, c.a, land, DAY_AND_WEEK!, s),
        },
        canRent(c, c.b, () => land, DAY_AND_WEEK!),
      ];
    },
  },
  {
    v: "b", title: "change it", roles: rentsOutIt, staged: STAGED_RENTAL, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...isRentedOut(c, c.a, () => land, DAY_AND_WEEK!),
        {
          name: "A sets another price and other periods, and takes the old listing down first", part: "when",
          actor: "A",
          stops: (asked) => stopsRenting(land)(asked),
          asks: [(asked) => stopsRenting(land)(asked), (asked) => rentsOut(land, ANOTHER!)(asked)],
          run: (s) => changesRental(c, c.a, land, ANOTHER!, s),
        },
        canRent(c, c.b, () => land, ANOTHER!),
      ];
    },
  },
  {
    v: "c", title: "take it down", roles: rentsOutIt, staged: STAGED_RENTAL, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...isRentedOut(c, c.a, () => land, DAY_AND_WEEK!),
        {
          name: "A removes it, and pays the fee", part: "when",
          actor: "A",
          stops: (asked) => stopsRenting(land)(asked),
          run: (s) => stopsRentingOut(c, c.a, land, s),
        },
        cantRent(c, c.b, () => land),
      ];
    },
  },
  byEmail("d", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A lists it for rent, and removes it", "It is no longer for rent"], "owns the LAND"),
  byEmail("e", "an email account's listing can't be changed, only taken down", LAND_BY_EMAIL, ["A signs in with the code from the email", "The page of its LAND offers to remove the rental, and not to change it"], "owns the LAND"),
]);

const tenant = { b: "rents the LAND" };
/** B rents A's LAND for a day. `operator`: who may build on it, if it isn't B. */
const rentsForADay = (c: Context, operator?: string): Step[] => {
  let land!: Token;
  const [day] = DAY_AND_WEEK!;
  const who = operator ?? c.b.address;
  return [
    ownsLand(c, c.a, (t) => (land = t)),
    ...isRentedOut(c, c.a, () => land, DAY_AND_WEEK!),
    manaPermission(c, c.b, SEPOLIA_RENTALS, "the Rentals contract", false),
    {
      name: `B picks one day${operator ? ", names another account as the operator," : ""} and pays`, part: "when",
      actor: "B",
      stops: letsSpendMana(SEPOLIA_RENTALS, day!.perDay, day!.perDay, SEPOLIA),
      asks: [letsSpendMana(SEPOLIA_RENTALS, day!.perDay, day!.perDay, SEPOLIA), (asked) => rents(land, c.a.address, day!, who)(asked)],
      async run(s) {
        await opensRental(c, c.b, land, 1, s);
        await reviewsRental(c.b, day!.perDay, s, operator);
        await paysRental(c.b, s);
      },
    },
    ...rentedAfter(c, () => land, { from: c.a, to: c.b, operator: () => who, days: 1 }),
  ];
};
/** A rental that nobody pays: staged, whatever the run is. */
const DEAR = "1000";
const RENT = variants("UC-29", "Rent a LAND", [
  { v: "a", title: "one day", roles: tenant, staged: STAGED_RENTAL, sends: "both", steps: (c) => rentsForADay(c) },
  { v: "b", title: "another account as the operator", roles: tenant, staged: STAGED_RENTAL, sends: "both", steps: (c) => rentsForADay(c, privateKeyToAccount(generatePrivateKey()).address) },
  {
    v: "c", title: "not enough MANA", roles: tenant, note: STAGED_RENTAL,
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...isRentedOut(c, c.a, () => land, [{ days: 1, perDay: DEAR }]),
        {
          name: "B opens the rental with too little MANA, and can't pay it", part: "then",
          actor: "B",
          async run(s) {
            await opensRental(c, c.b, land, 1, s);
            const page = c.b.page.getByTestId("land-rent-page");
            const told = page.getByText(/MANA/).filter({ hasText: /enough|insufficient|need|cover/i }).first();
            await told.waitFor({ timeout: PAGE_MS });
            const rent = rentButton(c.b);
            if ((await rent.isVisible()) && (await rent.isEnabled())) throw new Error("Rent can be pressed");
            return mustSay((await told.innerText()).replace(/\s+/g, " ").trim(), /MANA/);
          },
        },
      ];
    },
  },
  {
    v: "d", title: "signed out", roles: tenant, signedOut: ["b"], note: STAGED_RENTAL,
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...isRentedOut(c, c.a, () => land, DAY_AND_WEEK!),
        {
          name: "B picks one day, and signs in", part: "when",
          actor: "B",
          async run(s) {
            await picksPeriod(c, c.b, land, 1, s);
            const { pathname } = await s.wait("the page that Rent leads to", async () => {
              const url = new URL(c.b.page.url());
              return url.pathname.startsWith("/auth/") || url.pathname === "/shop/overview" ? url : undefined;
            }, PAGE_MS);
            if (pathname === "/shop/overview") throw new Error("Rent leads to the Shop's first page, and nothing asks B to sign in");
            await passLogin(c.b, s);
          },
        },
        {
          name: "B is back on the same LAND, and can rent it", part: "then",
          actor: "B",
          async run() {
            await c.b.page.waitForURL((url) => url.pathname.includes(land.tokenId), { timeout: PAGE_MS });
            const rent = rentButton(c.b);
            await rent.or(c.b.page.getByTestId("land-rent")).first().waitFor({ timeout: PAGE_MS });
            return (await rent.isVisible()) ? "The rental opens by itself" : "The rental waits for another press on Rent";
          },
        },
      ];
    },
  },
  {
    v: "e", title: "the listing changed while the rental was open", roles: tenant, note: STAGED_RENTAL,
    steps(c) {
      let land!: Token;
      let show!: (r: StagedRental | null) => Promise<void>;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...isRentedOut(c, c.a, () => land, DAY_AND_WEEK!, (f) => (show = f)),
        { name: "B opens the rental of one day", part: "given", actor: "B", run: (s) => opensRental(c, c.b, land, 1, s) },
        {
          name: "A takes it down, and lists it at 2 MANA a day", part: "when",
          actor: "Staged",
          async run() {
            const another = await stagedRental(c, c.a, land, ANOTHER!, { after: 1 });
            await seesItsCount(c.b, another);
            await show(another);
          },
        },
        {
          name: "B isn't asked to pay for the old one", part: "then",
          actor: "B",
          async run(s) {
            await reviewsRental(c.b, DAY_AND_WEEK![0]!.perDay, s);
            const page = c.b.page.getByTestId("land-rent-page");
            await page.getByRole("button", { name: "Confirm", exact: true }).click();
            const told = page.getByText(/isn't valid any more|changed/).first();
            await told.waitFor({ timeout: PAGE_MS });
            return mustSay((await told.innerText()).replace(/\s+/g, " ").trim(), /Nothing was sent|Review/);
          },
        },
      ];
    },
  },
  byEmail("f", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A rents it for a day from its own address", "A can publish on it"], "rents the LAND"),
]);

/** Asked again right before each one that sends, since the one before it may have claimed the only LAND there was. */
const waitsForADay = async (sites: string, { gas, a }: { gas: boolean; a: string }) => (gas && !(await overRentals(sites, a)).length ? TWO_DAYS : null);
const AFTER_RENT = variants("UC-30", "Claim it back, or rent it again", [
  {
    v: "a", title: "claim it back", roles: rentsOutIt, staged: STAGED_RENTAL, sends: "both", pending: waitsForADay,
    steps(c) {
      let land!: Token;
      return [
        wasRented(c, c.a, c.b, (t) => (land = t)),
        {
          name: "A claims it, and pays the fee", part: "when",
          actor: "A",
          stops: (asked) => claimsBack(land)(asked),
          run: (s) => claimsLand(c, c.a, land, s),
        },
        {
          name: "A holds it again", part: "then",
          actor: "Chain",
          async run() {
            if ((await holderOf(c, land)).toLowerCase() !== c.a.address.toLowerCase()) throw new Error("someone else does");
            return `ownerOf ${named(land)} is A`;
          },
        },
        landReceived(c, c.a, () => land),
      ];
    },
  },
  {
    v: "b", title: "rent it again without claiming it", roles: rentsOutIt, staged: STAGED_RENTAL, sends: "both", pending: waitsForADay,
    steps(c) {
      let land!: Token;
      return [
        wasRented(c, c.a, c.b, (t) => (land = t)),
        // The batch that rented it out put this permission back to off, if that is how it was.
        ...(c.gas ? [rentalsPermission(c, c.a, true)] : []),
        {
          name: "A signs another listing, with no fee", part: "when",
          actor: "A",
          stops: (asked) => rentsOut(land, DAY_AND_WEEK!)(asked),
          run: (s) => rentsItOutAgain(c, c.a, land, DAY_AND_WEEK!, s),
        },
        canRent(c, c.b, () => land, DAY_AND_WEEK!),
      ];
    },
  },
  byEmail("c", "an email account", `${LAND_BY_EMAIL}, and ${TWO_DAYS}`, ["A signs in with the code from the email", "A claims it", "A holds it again"], "owns the LAND"),
]);

const opensTransfer = async (c: Context, x: Person, land: Token, s: StepTools): Promise<void> => {
  await x.page.goto(`${tokenUrl(c.sites, land)}/manage`);
  const go = x.page.getByRole("link", { name: "Transfer", exact: true });
  await go.waitFor({ timeout: PAGE_MS });
  await s.shot("the page where its owner manages it");
  await go.click();
};
const MANAGE = variants("UC-31", "Manage and transfer a LAND", [
  {
    v: "a", title: "transfer it", roles: rentsOutIt, sends: "both",
    steps(c) {
      let land!: Token;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        {
          name: "A transfers it to B's address, and pays the fee", part: "when",
          actor: "A",
          stops: (asked) => transfers(land, c.a.address, c.b.address, true, SEPOLIA)(asked),
          async run(s) {
            await opensTransfer(c, c.a, land, s);
            await sendTo(c.a.page, c.b.address, s);
            await finishSending(c.a.page, s);
          },
        },
        ...ownedAfter(c, () => land, { from: c.a, to: c.b }),
        landReceived(c, c.b, () => land),
      ];
    },
  },
  {
    v: "b", title: "on sale or rented", roles: rentsOutIt, note: `${STAGED_LISTING} And, after it, the LAND's rental.`,
    steps(c) {
      let land!: Token;
      let takeDown!: () => Promise<void>;
      return [
        ownsLand(c, c.a, (t) => (land = t)),
        ...onSale(c, c.a, () => land, c.price, (off) => (takeDown = off), ON_LAND),
        {
          name: "On sale, it can't be transferred, and the Shop says why", part: "then",
          actor: "A",
          onFailure: "goes on",
          async run(s) {
            await opensTransfer(c, c.a, land, s);
            const told = c.a.page.getByTestId("shop-transfer-blocked");
            await appears(c.a.page, s, told);
            return mustSay((await told.innerText()).replace(/\s+/g, " ").trim(), /on sale/);
          },
        },
        {
          name: "Rented, it can't be sold or transferred, and the Shop says why", part: "then",
          actor: "A",
          async run() {
            await takeDown();
            const rental = await stagedRental(c, c.a, land, [{ days: 7, perDay: "1" }], { rented: { by: c.b, ago: 60_000 } });
            await showRental(c.a.page, rental);
            return isLocked(c, c.a, land);
          },
        },
      ];
    },
  },
  byEmail("c", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A transfers it", "The other account owns it on chain"], "owns the LAND"),
]);
const LANDS = [...SELL_LAND, ...LAND_OFFERS, ...RENT_OUT, ...RENT, ...AFTER_RENT, ...MANAGE];

/** A wearable or a NAME: on Ethereum both have the page of any item's copy. */
type Good = { pages: Pages & { of: string }; holds: typeof ownsLand; owned: Pick<Scenario, "pending" | "mayBeFreed"> };
/** `why`: what is said when neither wallet has a free one. */
const good = (of: string, called: string, why: string): Good => ({
  pages: { ...COPIES, at: SEPOLIA, of },
  holds: (c, x, got) => holds(c, x, got, { contract: of, called }),
  owned: {
    mayBeFreed: true,
    async pending(sites, { gas, a, b }) {
      for (const owner of [a, b]) if (await (gas ? freeToken : idleToken)(sites, of, owner)) return null;
      return why;
    },
  },
});
const MASK = good(SEPOLIA_MASKS, "a wearable", WEARABLE);
const OWN_NAME = good(SEPOLIA_NAMES, "a NAME", NAME);

async function opensAtPrice(c: Context, x: Person, token: Token, price: string): Promise<void> {
  await x.page.goto(tokenUrl(c.sites, token));
  await x.page.getByTestId("item-price").first().waitFor({ timeout: PAGE_MS });
  const shown = await text(x.page, "item-price");
  if (shown.match(/\d[\d.,]*/)?.[0] !== price) throw new Error(`the page shows a price of “${shown}”, not ${price} MANA`);
}
/** `x`, who doesn't own it, sees its price. Whether it can be bought is for the use case that buys one. */
const seesPrice = (c: Context, x: Person, token: () => Token, price: string): Step => ({
  name: `${x.name} sees it on sale for ${price} MANA`, part: "then",
  actor: x.name,
  async run(s) {
    await listedAt(c, s, token(), parseEther(price));
    await opensAtPrice(c, x, token(), price);
  },
});
/** B buys what A has on sale, with the permission for the MANA that it is asked for on the way. */
function buysOne(c: Context, { pages, holds: has }: Good): Step[] {
  let token!: Token;
  return [
    has(c, c.a, (t) => (token = t)),
    ...onSale(c, c.a, () => token, c.price, undefined, pages),
    allowsMarketplace(c, c.b, false, SEPOLIA),
    ...sale(c, { from: c.a, to: c.b }, () => token, {
      name: "B allows the MANA to be spent, and buys it", by: c.b,
      stops: paysMarketplace(c),
      asks: [paysMarketplace(c), (asked) => onlyOf(c.a, token, accepts("listing", [{ asset: token, price: c.price }], true, SEPOLIA))(asked)],
      async run(s) {
        await opensAtPrice(c, c.b, token, c.price);
        await buyButton(c.b.page).waitFor({ timeout: PAGE_MS });
        await s.shot("the token on sale, on its page");
        await buyButton(c.b.page).click();
        await paysOnEthereum(c.b, s);
      },
    }),
  ];
}
/** A sets another price for what it has on sale, and then takes it down. */
const repricesOne = (c: Context, token: () => Token): Step[] => {
  // The last that A signed: the one at the first price, and then the one at the new price.
  const takesDown: Stops = (asked) => onlyOf(c.a, token(), cancels(token(), true, SEPOLIA))(asked);
  return [
    {
      name: "A sets another price, and takes the old listing down first", part: "when",
      actor: "A",
      stops: takesDown,
      asks: [takesDown, (asked) => signs("listing", token(), NEW_PRICE, SEPOLIA)(asked)],
      async run(s) {
        await ownerAction(c.a.page, c.sites, token(), "owner-edit-price", s);
        await listToken(c.a.page, NEW_PRICE, s);
      },
    },
    seesPrice(c, c.b, token, NEW_PRICE),
    {
      name: "A takes it down", part: "when",
      actor: "A",
      stops: takesDown,
      async run(s) {
        await ownerAction(c.a.page, c.sites, token(), "owner-remove", s);
        await removeListing(c.a.page, s);
      },
    },
    {
      name: "It isn't on sale any more", part: "then",
      actor: "B",
      async run(s) {
        await listedAt(c, s, token(), null);
        await c.b.page.goto(tokenUrl(c.sites, token()));
        await notForSale(c.b);
      },
    },
  ];
};
function sellsOne(c: Context, { pages, holds: has }: Good): Step[] {
  let token!: Token;
  const lets = letsSell(pages.of, true, undefined, SEPOLIA);
  return [
    has(c, c.a, (t) => (token = t)),
    sellPermission(c, c.a, false, pages),
    {
      name: "A lists it for sale: a permission with a fee, and a signature", part: "when",
      actor: "A",
      stops: lets,
      asks: [lets, (asked) => signs("listing", token, c.price, SEPOLIA)(asked)],
      run: (s) => pages.list(c, c.a, token, c.price, s),
    },
    seesPrice(c, c.b, () => token, c.price),
    ...repricesOne(c, () => token),
  ];
}
function sendsOne(c: Context, { holds: has }: Good): Step[] {
  let token!: Token;
  return [
    has(c, c.a, (t) => (token = t)),
    {
      name: "A transfers it to B's address, and pays the fee", part: "when",
      actor: "A",
      stops: (asked) => transfers(token, c.a.address, c.b.address, true, SEPOLIA)(asked),
      async run(s) {
        await ownerAction(c.a.page, c.sites, token, "owner-transfer", s);
        await sendTo(c.a.page, c.b.address, s);
        await finishSending(c.a.page, s);
      },
    },
    ...ownedAfter(c, () => token, { from: c.a, to: c.b }),
  ];
}

const nameField = (x: Person) => x.page.getByRole("textbox", { name: "Search for a NAME" });
const claimButton = (x: Person) => x.page.getByRole("button", { name: /^Claim/ }).first();
const opensNames = async (c: Context, x: Person) => {
  await x.page.goto(`${c.sites}/shop/names`);
  await nameField(x).waitFor({ timeout: PAGE_MS });
};
/** What a NAME paid with Credits waits for. */
const CREDITS_THERE = "a way to pay with Credits on Sepolia";
const freeName = () => `e2e${Date.now().toString(36)}`.slice(0, 15);
/** Why nobody can register a NAME on the site, when the site says so of one that nobody has. */
async function namesOff(sites: string): Promise<string | null> {
  const lines = [{ asset: { chainId: SEPOLIA.chain.id, contract: SEPOLIA_NAMES, token: { kind: "token", tokenId: "1" } }, listing: { name: freeName() }, quantity: 1 }];
  const res = await fetch(`${sites}/shop-api/v1/purchase-offers`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lines }), signal: AbortSignal.timeout(20_000) });
  const [offer] = ((await res.json()) as { offers: { error?: string; message?: string }[] }).offers;
  return offer?.message?.includes("not one the Shop settles on") ? "the site to settle NAMEs on Sepolia" : null;
}
/** `x` types a NAME that nobody has, which can be claimed. */
const typesFreeName = (c: Context, x: Person, got: (name: string) => void): Step => ({
  name: `${x.name} types a NAME that nobody has`, part: "given",
  actor: x.name,
  async run() {
    const name = freeName();
    await opensNames(c, x);
    await nameField(x).fill(name);
    const free = x.page.getByText(`${name} is available!`);
    await free.waitFor({ timeout: PAGE_MS });
    if (!(await claimButton(x).isEnabled())) throw new Error("it can't be claimed");
    got(name);
    return `“${name} is available!”, and the button says “${(await claimButton(x).innerText()).replace(/\s+/g, " ").trim()}”`;
  },
});
const again = (x: Person) => x.page.getByRole("dialog").getByLabel("Re-enter the NAME");
const claims = (x: Person): Step => ({
  name: `${x.name} presses Claim name, and is asked to type it again`, part: "when",
  actor: x.name,
  async run(s) {
    await claimButton(x).click();
    await appears(x.page, s, again(x));
  },
});
const NAMES = [
  ...variants("UC-32", "Register a new NAME", [
    ...(["a", "b", "c"] as const).map((v): Variant => {
      let name!: string;
      return {
        v, roles: { a: "registers the NAME" }, pending: namesOff,
        title: v === "a" ? "with MANA" : v === "b" ? "with Credits" : "short of Credits, so it buys a pack on the way",
        blocked: v === "a" ? "100 test MANA for A on Sepolia, which a new NAME costs" : CREDITS_THERE,
        steps: (c) => [
          typesFreeName(c, c.a, (n) => (name = n)),
          claims(c.a),
          {
            name: "A types it again, and sees how it can pay", part: "when",
            actor: "A",
            async run() {
              await again(c.a).fill(name);
              await c.a.page.waitForTimeout(3000);
              return mustSay((await c.a.page.getByRole("dialog").innerText()).replace(/\s+/g, " "), v === "a" ? /MANA/ : /Credits/);
            },
          },
          later(v === "a" ? "A pays with MANA, and the fee" : v === "b" ? "A pays with Credits" : "A buys a pack, and pays with Credits", "when", "A"),
          later("A owns the NAME on chain, and sees it in My items", "then", "A"),
        ],
      };
    }),
    {
      v: "d", title: "a NAME that can't be registered", roles: { a: "looks for a NAME" }, pending: namesOff,
      steps: (c) => [
        {
          name: "One too short, too long or with other characters can't be claimed", part: "then",
          actor: "A",
          onFailure: "goes on",
          async run(s) {
            await opensNames(c, c.a);
            await nameField(c.a).fill("a");
            const short = c.a.page.getByText(/at least 2 characters/);
            await short.first().waitFor({ timeout: PAGE_MS });
            if (await claimButton(c.a).isEnabled()) throw new Error("one that is too short can be claimed");
            await s.shot("one that is too short");
            const told = [`too short: “${(await short.first().innerText()).trim()}”`];
            for (const [typed, left, what] of [["e2e-!ñ x9", "e2ex9", "characters that aren't allowed"], ["abcdefghijklmnopqrst", "abcdefghijklmno", "more than 15 letters"]] as const) {
              await nameField(c.a).fill(typed);
              await c.a.page.waitForTimeout(500);
              await s.shot(what);
              const kept = await nameField(c.a).inputValue();
              if (kept !== left) throw new Error(`with ${what}, the field keeps “${kept}”`);
              told.push(`${what}: the field drops them, and keeps “${kept}”`);
            }
            return told.join("; ");
          },
        },
        {
          name: "One that someone has is shown as taken", part: "then",
          actor: "A",
          onFailure: "goes on",
          async run() {
            const { name } = (await findLand(c, "category=ens&first=20", "NAME", (l) => /^[a-z0-9]{2,15}$/i.test(l.row.nft.name))).row.nft;
            await nameField(c.a).fill(name);
            const said = c.a.page.getByText(/is taken/);
            await said.first().waitFor({ timeout: PAGE_MS });
            if (await claimButton(c.a).isEnabled()) throw new Error("it can be claimed");
            return `“${name}”: “${(await said.first().innerText()).trim()}”`;
          },
        },
        {
          name: "One that nobody has isn't", part: "then",
          actor: "A",
          async run() {
            const name = freeName();
            await nameField(c.a).fill(name);
            const said = c.a.page.getByText(new RegExp(`${name} is available!|is taken`));
            await c.a.page.waitForTimeout(3000);
            await said.first().waitFor({ timeout: PAGE_MS });
            if (/is taken/.test(await said.first().innerText())) throw new Error(`the page says that “${name}” is taken too`);
          },
        },
      ],
    },
    {
      v: "e", title: "the second time it is typed doesn't match", roles: { a: "registers the NAME" }, pending: namesOff,
      steps(c) {
        let name!: string;
        return [
          typesFreeName(c, c.a, (n) => (name = n)),
          claims(c.a),
          {
            name: "A types another one, and can't go on", part: "then",
            actor: "A",
            async run() {
              const dialog = c.a.page.getByRole("dialog");
              await again(c.a).fill(`${name.slice(0, -1)}${name.endsWith("x") ? "y" : "x"}`);
              const told = dialog.getByText("Names do not match");
              await told.waitFor({ timeout: PAGE_MS });
              const buy = dialog.getByRole("button", { name: /^(Buy|Continue|Confirm|Authorize|Pay)/i });
              for (const button of await buy.all()) if (await button.isEnabled()) throw new Error(`“${(await button.innerText()).trim()}” can be pressed`);
              return mustSay((await told.innerText()).trim(), /do not match/);
            },
          },
        ];
      },
    },
    {
      v: "f", title: "signed out", roles: { a: "registers the NAME" }, signedOut: ["a"], pending: namesOff,
      steps(c) {
        let name!: string;
        return [
          typesFreeName(c, c.a, (n) => (name = n)),
          {
            name: "A presses Claim name, and signs in", part: "when",
            actor: "A",
            async run(s) {
              await claimButton(c.a).click();
              await passLogin(c.a, s);
            },
          },
          {
            name: "A is back with the same NAME", part: "then",
            actor: "A",
            async run() {
              await nameField(c.a).waitFor({ timeout: PAGE_MS });
              await c.a.page.waitForTimeout(4000);
              const kept = await nameField(c.a).inputValue();
              if (kept !== name) throw new Error(kept ? `the page came back with “${kept}”` : "the NAME has to be typed again");
              return (await again(c.a).isVisible()) ? "The purchase opens by itself" : "The purchase waits for another press on Claim name";
            },
          },
        ];
      },
    },
  ]),
  ...variants("UC-33", "Buy, sell and transfer a used NAME", [
    {
      v: "a", title: "sell it, and buy it", roles: { a: "sells the NAME", b: "buys it" }, staged: STAGED_LISTING, sends: "both",
      mayBeFreed: true, pending: async (sites, run) => (await OWN_NAME.owned.pending!(sites, run)) ?? namesOff(sites),
      steps: (c) => buysOne(c, OWN_NAME),
    },
    byEmail("b", "an email account buys one", `${INBOX}, the Shop selling used NAMEs to one, and that account's own MANA and ETH on Sepolia`, ["A signs in with the code from the email", "A buys a NAME that is on sale, from its own address", "A owns it on chain, and the NAME answers for A"], "buys the NAME with an email account"),
    { v: "c", title: "transfer it", roles: { a: "owns the NAME" }, sends: "both", ...OWN_NAME.owned, steps: (c) => sendsOne(c, OWN_NAME) },
    byEmail("d", "an email account transfers it", `${INBOX}, and that account's own NAME and ETH on Sepolia`, ["A signs in with the code from the email", "A transfers it, in two transactions", "The other account owns it on chain"], "owns the NAME"),
    {
      v: "e", title: "change its price, and take it down", roles: { a: "owns the NAME" }, staged: STAGED_LISTING, sends: "both", ...OWN_NAME.owned,
      steps(c) {
        let name!: Token;
        return [OWN_NAME.holds(c, c.a, (t) => (name = t)), ...onSale(c, c.a, () => name, c.price, undefined, OWN_NAME.pages), ...repricesOne(c, () => name)];
      },
    },
    {
      v: "f", title: "signed out, one that is on sale", roles: { a: "buys the NAME" }, signedOut: ["a"], pending: namesOff,
      steps(c) {
        let tokenId = "";
        return [
          {
            name: "A opens a NAME that is on sale, presses Buy, and signs in", part: "when",
            actor: "A",
            async run(s) {
              const [row] = (await shopApi<{ data?: ResaleRow[] }>(c.sites, "nfts?category=ens&isOnSale=true&first=1"))?.data ?? [];
              if (!row) throw new Error("the site has no NAME on sale today");
              tokenId = row.nft.tokenId;
              await c.a.page.goto(tokenUrl(c.sites, { contract: row.nft.contractAddress, tokenId }));
              const buy = c.a.page.getByRole("button", { name: /^Buy with MANA$/i, disabled: false }).first();
              await buy.waitFor({ timeout: PAGE_MS });
              await s.shot("the NAME, on sale");
              await buy.click();
              await passLogin(c.a, s);
              return `“${row.nft.name}”`;
            },
          },
          {
            name: "A is back on the NAME, and can go on", part: "then",
            actor: "A",
            async run() {
              await c.a.page.waitForURL((url) => url.pathname.includes(tokenId), { timeout: PAGE_MS });
              await c.a.page.getByRole("button", { name: /^Buy with MANA$/i, disabled: false }).or(c.a.page.getByRole("dialog").filter({ hasText: /MANA/ })).first().waitFor({ timeout: PAGE_MS });
            },
          },
        ];
      },
    },
  ]),
];

const MORE_NAMES = variants("UC-32", "Register a new NAME", [
  byEmail("g", "an email account, with Credits", CREDITS_THERE, ["A signs in with the code from the email", "A pays for the NAME with Credits", "A owns it on chain"], "registers the NAME"),
  waits("h", "and use it as the avatar's name", "the Shop to set a NAME as the avatar's name", "A owns a NAME", "A assigns it to its avatar in the Shop", "A's profile has that name", { a: "owns the NAME" }),
]);

/** `x` goes up to signing an offer, or to letting the marketplace spend its MANA for it, on a token of someone else's. */
const offersOn = (c: Context, x: Person, name: string, found: () => Promise<Token>, pages: Pages): Step => {
  let token!: Token;
  return {
    name, part: "then",
    actor: x.name,
    stops: (asked) => either(signs("offer", token, c.price, SEPOLIA), letsSpendMana(SEPOLIA.marketplace, c.price, c.price, SEPOLIA))(asked),
    async run(s) {
      token = await found();
      await pages.offer(c, x, token, c.price, s);
    },
  };
};
const firstOf = async (c: Context, query: string, what: string): Promise<Token> => {
  const row = ((await shopApi<{ data?: ResaleRow[] }>(c.sites, `nfts?${query}&network=ETHEREUM&first=50`))?.data ?? []).find((r) => ![c.a, c.b].some((x) => x.address.toLowerCase() === r.nft.owner.toLowerCase()));
  if (!row) throw new Error(`the site has no ${what} today`);
  return { contract: row.nft.contractAddress.toLowerCase(), tokenId: row.nft.tokenId };
};
const WEARABLES = variants("UC-43", "A wearable on Ethereum", [
  { v: "a", title: "make an offer on one", roles: { b: "makes the offer" }, note: "Goes up to the signature: the wearable is someone else's.", steps: (c) => [offersOn(c, c.b, "B makes an offer on a wearable of someone else's", () => firstOf(c, "category=wearable", "wearable on Ethereum"), { ...ON_LAND, offer: (_c, x, t, price, s) => makeOffer(x.page, c.sites, t, price, s) })] },
  { v: "b", title: "buy one that is on sale", roles: { b: "buys it" }, staged: STAGED_LISTING, sends: "both", ...MASK.owned, steps: (c) => buysOne(c, MASK) },
  { v: "c", title: "put it on sale, change its price and take it down", roles: { a: "sells it" }, sends: "both", ...MASK.owned, steps: (c) => sellsOne(c, MASK) },
  {
    v: "d", title: "accept an offer on it", roles: { a: "sells it", b: "makes the offer" }, staged: STAGED_OFFER, sends: "both", ...MASK.owned,
    steps(c) {
      let mask!: Token;
      return [
        MASK.holds(c, c.a, (t) => (mask = t)),
        ...offered(c, c.b, c.a, () => mask, c.price, { pages: MASK.pages }),
        sellPermission(c, c.a, false, MASK.pages),
        ...sale(c, { from: c.a, to: c.b }, () => mask, {
          name: "A accepts it: a permission and the sale, each with its fee", by: c.a,
          stops: letsSell(SEPOLIA_MASKS, true, undefined, SEPOLIA),
          asks: [letsSell(SEPOLIA_MASKS, true, undefined, SEPOLIA), (asked) => onlyOf(c.b, mask, accepts("offer", [{ asset: mask, price: c.price }], true, SEPOLIA))(asked)],
          run: (s) => acceptOffer(c.a.page, c.sites, mask, c.price, s),
        }),
        notified(c, c.b, "the offer was accepted", accepted(() => mask)),
      ];
    },
  },
  { v: "e", title: "transfer it", roles: { a: "sends it" }, sends: "both", ...MASK.owned, steps: (c) => sendsOne(c, MASK) },
  byEmail("f", "an email account buys one", `${INBOX}; ${WEARABLE}`, ["A signs in with the code from the email", "A buys it from its own address", "A owns it on chain"]),
  byEmail("g", "an email account puts it on sale, takes it down, and accepts an offer on it", `${INBOX}; ${WEARABLE}`, ["A signs in with the code from the email", "A puts it on sale, and takes it down", "B makes an offer, and A accepts it", "B owns it on chain"], "sells it"),
  byEmail("h", "an email account makes an offer on one, and cancels it", `${INBOX}, and that account's own ETH and MANA on Sepolia`, ["A signs in with the code from the email", "A makes an offer from its own address, and cancels it", "It is no longer open"], "makes the offer"),
  byEmail("i", "an email account transfers it", `${INBOX}; ${WEARABLE}`, ["A signs in with the code from the email", "A transfers it from its own address", "The other account owns it on chain"], "sends it"),
]);
const ESTATES_OWN = variants("UC-44", "An Estate of one's own", [
  { v: "a", title: "make an offer on one", roles: { b: "makes the offer" }, note: "Goes up to the signature: the Estate is someone else's.", pending: estatesOff, steps: (c) => [offersOn(c, c.b, "B makes an offer on an Estate of someone else's", async () => itsToken(await findLand(c, "category=estate&first=50", "Estate with parcels", (l) => !!l.size && l.row.nft.owner.toLowerCase() !== c.b.address.toLowerCase())), ON_ESTATE)] },
  waits("b", "sell it, and take it down", ESTATE, "A owns an Estate", "A puts it on sale, and takes it down", "It can't be bought any more", { a: "owns the Estate" }),
  waits("c", "accept an offer on it", ESTATE, "B has an offer on A's Estate", "A accepts it", "B owns it on chain, with its parcels", { a: "owns the Estate" }),
  {
    v: "d", title: "rent it out, and take it down", roles: { a: "owns the Estate" }, sends: "both",
    steps(c) {
      let estate!: Token;
      return [
        ownsEstate(c, c.a, (t) => (estate = t)),
        rentalsPermission(c, c.a, false, SEPOLIA_ESTATES),
        {
          name: "A lets the Rentals contract use it, and signs the price per day and the periods", part: "when",
          actor: "A",
          stops: letsSell(SEPOLIA_ESTATES, true, SEPOLIA_RENTALS, SEPOLIA),
          asks: [letsSell(SEPOLIA_ESTATES, true, SEPOLIA_RENTALS, SEPOLIA), (asked) => rentsOut(estate, DAY_AND_WEEK!)(asked)],
          run: (s) => rentsItOut(c, c.a, estate, DAY_AND_WEEK!, s),
        },
        canRent(c, c.b, () => estate, DAY_AND_WEEK!),
        {
          name: "A removes it, and pays the fee", part: "when",
          actor: "A",
          stops: (asked) => stopsRenting(estate)(asked),
          run: (s) => stopsRentingOut(c, c.a, estate, s),
        },
        cantRent(c, c.b, () => estate),
      ];
    },
  },
  {
    v: "e", title: "transfer it", roles: { a: "owns the Estate", b: "gets it, and sends it back" }, sends: "both",
    steps(c) {
      let estate: Token | undefined;
      const its = () => estate!;
      // The notices, and what A's wallet had sent, right before it leaves.
      let [known, earlier]: [ReadonlySet<string>, readonly string[]] = [new Set(), []];
      const sends = (from: Person, to: Person) => async (s: StepTools) => {
        await opensTransfer(c, from, its(), s);
        await sendTo(from.page, to.address, s);
        await finishSending(from.page, s);
      };
      return [
        ownsEstate(c, c.a, (t) => {
          estate = t;
          [known, earlier] = [new Set(c.known), [...c.a.wallet.sent]];
        }),
        ...withParcels(c, its, [
          {
            name: "A transfers it to B's address, and pays the fee", part: "when",
            actor: "A",
            stops: (asked) => transfers(its(), c.a.address, c.b.address, true, SEPOLIA)(asked),
            run: sends(c.a, c.b),
          },
          ...ownedAfter(c, its, { from: c.a, to: c.b }),
          landReceived(c, c.b, its),
        ]),
        {
          name: "B sends it back to A, which the other use cases need to own one", part: "when",
          actor: "B",
          stops: (asked) => transfers(its(), c.b.address, c.a.address, true, SEPOLIA)(asked),
          run: sends(c.b, c.a),
        },
        ...ownedAfter(c, its, { from: c.b, to: c.a }).slice(0, 2),
        landReceived(c, c.a, its),
        ...(c.gas ? [{
          name: "A has its Estate back", part: "after", always: true,
          actor: "Chain",
          onFailure: "goes on",
          async run(s) {
            if (!estate) return "It had none to send";
            const said = await givenBack(c, s, c.a, c.b, estate);
            // What was still on its way when a step failed is mined by now, so the chain tells whether it left.
            if (await hasLeft(c, c.a, estate, earlier)) await siteCaughtUp(c, s, estate, c.a, c.b, known);
            return said;
          },
        } satisfies Step] : []),
      ];
    },
  },
  byEmail("f", "an email account buys one, and makes an offer on another", `${LAND_BY_EMAIL}; ${ESTATE}`, ["A signs in with the code from the email", "A buys the Estate from its own address, and makes an offer on another", "A owns it on chain, with its parcels"], "buys the Estate"),
  byEmail("g", "an email account sells it, rents it out and transfers it", `${INBOX}; ${ESTATE}`, ["A signs in with the code from the email", "A puts it on sale and takes it down, does the same for rent, and transfers it", "The other account owns it on chain, with its parcels"], "owns the Estate"),
  waits("h", "rent it", ESTATE, "A has its Estate for rent", "B rents it for a day", "B can publish on its parcels", { a: "owns the Estate" }),
]);

/** What a run that sends does with a LAND starts with a free one, and each rental keeps one for its days. */
const needs = (contract: string, called: string) => (s: Scenario): Scenario => (!s.sends || s.pending ? s : {
  ...s,
  mayBeFreed: true,
  pending: async (sites, { gas, a, b }) => (gas && !(await freeToken(sites, contract, a)) && !(await freeToken(sites, contract, b)) ? `${called} of A's or B's that is not on sale, for rent, rented or with an offer on it` : null),
});
export const ON_ETHEREUM: readonly Scenario[] = [...[...BUY_LAND, ...LANDS].map(needs(SEPOLIA_LAND, "a LAND")), ...NAMES, ...MORE_NAMES, ...WEARABLES, ...ESTATES_OWN.map(needs(SEPOLIA_ESTATES, "an Estate"))].map((s) => ({ ...s, on: SEPOLIA }));
