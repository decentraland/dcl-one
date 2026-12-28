// The catalogue's areas on Ethereum, so on Sepolia here: LAND and Estates, and NAMEs. Each goes as far as it can with the
// site's own LAND and NAMEs, and what needs money or a LAND of ours on Sepolia waits.
import { sepolia } from "viem/chains";
import { passLogin } from "./actor.mts";
import { byEmail, INBOX, later, MOCK_CARD, mustSay, TWO_DAYS, variants, waits, type Variant } from "./case.mts";
import { PAGE_MS, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { appears, shopApi, text, tokenUrl, type ResaleRow } from "./shop.mts";

const LAND = "test ETH on Sepolia, and a LAND of our own there";
const LAND_AND_MANA = "test ETH and test MANA on Sepolia, and a LAND of our own there";
const LAND_BY_EMAIL = `${INBOX}, and ${LAND_AND_MANA}`;
/** Decentraland's registrar of NAMEs on Sepolia. */
const SEPOLIA_NAMES = "0x7518456ae93eb98f3e64571b689c626616bb7f30";
const NAME = "test ETH and test MANA on Sepolia, and a NAME of our own there";

type Land = { row: ResaleRow; size: number | null; estate: string | null };
const landUrl = (c: Context, l: Land) => tokenUrl(c.sites, { contract: l.row.nft.contractAddress, tokenId: l.row.nft.tokenId });
/** A LAND of the site that `fits`, as it is there today. */
const findLand = async (c: Context, query: string, what: string, fits: (l: Land) => boolean): Promise<Land> => {
  type Row = ResaleRow & { nft: { data?: { parcel?: { estate: { name?: string } | null }; estate?: { size: number } } } };
  const found = ((await shopApi<{ data?: Row[] }>(c.sites, `nfts?${query}`))?.data ?? []).map((row) => ({ row, size: row.nft.data?.estate?.size ?? null, estate: row.nft.data?.parcel?.estate ? row.nft.data.parcel.estate.name || "an Estate" : null })).find(fits);
  if (!found) throw new Error(`the site has no ${what} today`);
  return found;
};
const PARCELS_ON_SALE = "category=parcel&isOnSale=true&first=20";
const priceOf = (l: Land) => `${Number(BigInt(l.row.order!.price) / 10n ** 18n)} MANA`;
const opensLand = async (c: Context, x: Person, l: Land) => {
  await x.page.goto(landUrl(c, l));
  await x.page.locator('[data-testid="land-branch"][data-kind]').waitFor({ timeout: PAGE_MS });
};
/** The page has another one beside its list of offers. */
const offerButton = (x: Person) => x.page.getByTestId("land-sale-box").getByTestId("make-offer");
const onSaleLand = (c: Context, x: Person, got: (l: Land) => void): Step => ({
  name: `${x.name} opens a LAND that is on sale`, part: "given",
  actor: x.name,
  async run() {
    const land = await findLand(c, PARCELS_ON_SALE, "LAND on sale", (l) => !!l.row.order);
    got(land);
    await opensLand(c, x, land);
    await x.page.getByTestId("land-buy").waitFor({ timeout: PAGE_MS });
    return `${priceOf(land)}, at ${await text(x.page, "land-price")}`;
  },
});
/** Buy with MANA: the purchase opens, and the wallet, which starts on Amoy, moves to Sepolia as the Shop asks. */
const opensPurchase = (x: Person): Step => ({
  name: `${x.name} presses Buy with MANA, and moves the wallet to Sepolia`, part: "when",
  actor: x.name,
  async run(s) {
    await x.page.getByTestId("land-buy").click();
    const dialog = x.page.getByTestId("land-trade-buy");
    await appears(x.page, s, dialog);
    const go = dialog.getByTestId("order-switch");
    // The purchase shows Buy, off, until it has read the listing and the wallet's network.
    await go.waitFor({ timeout: PAGE_MS });
    await s.shot("the wallet is on another network");
    const words = (await go.innerText()).trim();
    await go.click();
    await appears(x.page, s, dialog.getByTestId("order-buy"));
    if (x.wallet.chainId() !== sepolia.id) throw new Error(`the wallet is on chain ${x.wallet.chainId()}, not on Sepolia`);
    return `The Shop's button says “${words}”`;
  },
});
const shortOfMana = (x: Person): Step => ({
  name: `${x.name} has too little MANA there, and can't buy it`, part: "then",
  actor: x.name,
  async run() {
    const dialog = x.page.getByTestId("land-trade-buy");
    await dialog.getByText(/doesn't cover this price|enough MANA/).first().waitFor({ timeout: PAGE_MS });
    if (await dialog.getByTestId("order-buy").isEnabled()) throw new Error("Buy can be pressed");
    return mustSay((await dialog.innerText()).replace(/\s+/g, " "), /MANA/);
  },
});
/** The purchase of a LAND, up to where money is needed. */
const buysLand = (c: Context, then: string[]): Step[] => [onSaleLand(c, c.b, () => {}), opensPurchase(c.b), ...then.map((name, n) => later(name, n < then.length - 1 ? "when" : "then", "B"))];
const buyer = { b: "buys the LAND" };
const owner = { a: "owns the LAND" };

const BUY_LAND = variants("UC-25", "Buy a LAND or an Estate", [
  { v: "a", title: "a parcel, for the first time", roles: buyer, blocked: LAND_AND_MANA, steps: (c) => buysLand(c, ["B allows the MANA to be spent, and buys it", "B owns it on chain, and A is notified"]) },
  waits("b", "an Estate", "test ETH and test MANA on Sepolia, and an Estate of our own there", "A has put an Estate up for sale", "B buys it", "B owns it on chain, with all of its parcels", buyer),
  waits("c", "an earlier, smaller permission for the MANA", LAND_AND_MANA, "B allowed less MANA than it costs", "B buys it, in three transactions", "B owns it on chain", buyer),
  {
    v: "d", title: "the wallet is on another network", roles: buyer,
    steps: (c) => [
      onSaleLand(c, c.b, () => {}),
      opensPurchase(c.b),
      {
        name: "The purchase goes on, on Sepolia", part: "then",
        actor: "B",
        async run() {
          const dialog = c.b.page.getByTestId("land-trade-buy");
          if (await dialog.getByTestId("order-switch").isVisible()) throw new Error("it still asks to change the network");
          await dialog.getByTestId("order-buy").waitFor({ timeout: PAGE_MS });
        },
      },
    ],
  },
  { v: "e", title: "not enough MANA", roles: buyer, steps: (c) => [onSaleLand(c, c.b, () => {}), opensPurchase(c.b), shortOfMana(c.b)] },
  waits("f", "not enough ETH for the fee", "test MANA on Sepolia, and a LAND on sale there whose signature is real", "B holds the MANA and no ETH", "B presses Buy", "The Shop says that it needs ETH, or only the wallet does", buyer),
  {
    v: "g", title: "an Estate whose parcels changed, or with none", roles: buyer,
    note: "Staged: the site's answer about one Estate. No Estate on the site is in either state.",
    steps(c) {
      let land!: Land;
      let sale!: ResaleRow["order"];
      const shows = async (size: number) => {
        await c.b.page.unrouteAll({ behavior: "ignoreErrors" });
        await c.b.page.route((url) => url.pathname.endsWith("/v1/nfts") && url.searchParams.get("tokenId") === land.row.nft.tokenId, async (route) => {
          const answer = (await (await route.fetch()).json()) as { data: { nft: { data: { estate: { size: number; parcels: unknown[] } }; activeOrderId?: string }; order: unknown }[] };
          const row = answer.data[0];
          if (!row) return route.fulfill({ json: answer });
          const parcels = Array.from({ length: size }, (_, n) => ({ x: 55 + (n % 5), y: 35 + Math.floor(n / 5) }));
          Object.assign(row.nft.data.estate, { size, parcels });
          // Put up for sale before the registry's change of May 2026.
          row.order = { ...sale, contractAddress: land.row.nft.contractAddress, tokenId: land.row.nft.tokenId, issuedId: null, createdAt: Date.UTC(2026, 0, 1), updatedAt: Date.UTC(2026, 0, 1) };
          return route.fulfill({ json: answer });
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
            await opensLand(c, c.b, land);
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
            await opensLand(c, c.b, land);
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
    v: "h", title: "not on sale, or a parcel inside an Estate", roles: { b: "looks at two LANDs" }, note: "A LAND of the person's own needs one on Sepolia, so it isn't checked here.",
    steps: (c) => [
      {
        name: "A LAND that isn't on sale can't be bought", part: "then",
        actor: "B",
        onFailure: "goes on",
        async run() {
          await opensLand(c, c.b, await findLand(c, "category=parcel&first=50", "LAND that isn't on sale", (l) => !l.row.order && !l.estate));
          await c.b.page.getByTestId("land-not-for-sale").waitFor({ timeout: PAGE_MS });
          if (await c.b.page.getByTestId("land-buy").isVisible()) throw new Error("it can be bought");
          return mustSay(await text(c.b.page, "land-not-for-sale"), /not listed for sale/);
        },
      },
      {
        name: "A parcel inside an Estate can't be bought or get an offer on its own", part: "then",
        actor: "B",
        async run() {
          await opensLand(c, c.b, await findLand(c, "category=parcel&first=50", "parcel inside an Estate", (l) => !!l.estate));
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
  byEmail("k", "an email account with no ETH", `${INBOX}, and a LAND on sale there whose signature is real`, ["A signs in with the code from the email", "The Shop says what is missing, and shows the account's address"], "buys the LAND"),
]);

const lands = (uc: string, title: string, role: string, list: [v: string, title: string, given: string, when: string, then: string, blocked?: string][], more: Variant[] = []): Scenario[] =>
  variants(uc, title, [...list.map(([v, name, given, when, then, blocked = LAND]) => waits(v, name, blocked, given, when, then, { a: role })), ...more].sort((x, y) => x.v.localeCompare(y.v)));
const RENTED = `${LAND_AND_MANA}, and ${TWO_DAYS}`;
const LANDS = [
  ...lands("UC-26", "Sell a LAND", "sells the LAND", [
    ["a", "for the first time", "A owns a LAND", "A lists it for sale: a permission with a fee, and a signature", "It is on sale at that price"],
    ["b", "change the price", "A has a LAND on sale", "A sets another price", "Only the new price can be bought"],
    ["c", "take it down", "A has a LAND on sale", "A takes it down", "It can't be bought any more"],
  ], [byEmail("d", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A lists it, and takes it down", "It is no longer on sale"], "sells the LAND")]),
  ...variants("UC-27", "Offers on a LAND", [
    {
      v: "a", title: "make it, and accept it", roles: { b: "makes the offer" }, blocked: LAND_AND_MANA,
      steps(c) {
        return [
          onSaleLand(c, c.b, () => {}),
          {
            name: "B opens the offer, which says that it has too little MANA there", part: "when",
            actor: "B",
            async run(s) {
              await offerButton(c.b).click();
              const amount = c.b.page.getByLabel("Offer amount");
              await appears(c.b.page, s, amount);
              await amount.fill("1");
              const told = c.b.page.getByRole("dialog").getByText(/enough MANA/).first();
              await told.waitFor({ timeout: PAGE_MS });
              return mustSay((await told.innerText()).replace(/\s+/g, " "), /don't have enough MANA/);
            },
          },
          later("A accepts it, and pays the fee", "when", "A"),
          later("B owns it on chain, and both are notified", "then", "B"),
        ];
      },
    },
    waits("b", "make it, and cancel it", LAND_AND_MANA, "B has an open offer on A's LAND", "B cancels it", "A can't accept it any more", { b: "makes the offer" }),
    byEmail("c", "an email account makes it", LAND_BY_EMAIL, ["A signs in with the code from the email", "A makes an offer, and cancels it", "It is no longer open"], "makes the offer"),
    byEmail("d", "an email account accepts it", LAND_BY_EMAIL, ["A signs in with the code from the email", "A accepts an offer on its LAND", "The one who made it owns the LAND"], "owns the LAND"),
  ]),
  ...lands("UC-28", "Rent out a LAND", "owns the LAND", [
    ["a", "for the first time", "A owns a LAND that isn't rented", "A lets the Rentals contract use it, and signs the price per day and the periods", "It is for rent, with those periods"],
    ["b", "change it", "A's LAND is for rent", "A removes the old listing, and signs another", "Only the new one can be rented"],
    ["c", "take it down", "A's LAND is for rent", "A removes it", "It can't be rented any more"],
  ], [byEmail("d", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A lists it for rent, and removes it", "It is no longer for rent"], "owns the LAND")]),
  ...lands("UC-29", "Rent a LAND", "rents the LAND", [
    ["a", "one day", "B's LAND is for rent", "A picks one day, and pays", "The page says until when it is rented, and B can't sell or transfer it", LAND_AND_MANA],
    ["b", "another account as the operator", "B's LAND is for rent", "A rents it, with another account as its operator", "That account is the operator on chain", LAND_AND_MANA],
    ["c", "not enough MANA", "B's LAND is for rent", "A opens the rental with too little MANA", "It can't be paid"],
    ["d", "signed out", "B's LAND is for rent", "A presses Rent without signing in", "It asks to sign in, and comes back"],
    ["e", "the listing changed while the rental was open", "B's LAND is for rent", "Its listing changes while A has the rental open", "A isn't asked to pay for the old one"],
  ]),
  ...lands("UC-30", "Claim it back, or rent it again", "owns the LAND", [
    ["a", "claim it back", "The rental of A's LAND is over", "A claims it", "A holds it again", RENTED],
    ["b", "rent it again without claiming it", "The rental of A's LAND is over", "A signs another listing", "It is for rent again", RENTED],
  ], [byEmail("c", "an email account", `${INBOX}, and ${RENTED}`, ["A signs in with the code from the email", "A claims it", "A holds it again"], "owns the LAND")]),
  ...variants("UC-31", "Manage and transfer a LAND", [
    waits("a", "transfer it", LAND, "A owns a LAND", "A transfers it to B", "B owns it on chain", owner),
    waits("b", "on sale or rented", LAND, "A's LAND is on sale", "A opens Manage", "The transfer is locked, and it says why", owner),
    byEmail("c", "an email account", LAND_BY_EMAIL, ["A signs in with the code from the email", "A transfers it", "The other account owns it on chain"], "owns the LAND"),
  ]),
];

const nameField = (x: Person) => x.page.getByRole("textbox", { name: "Search for a NAME" });
const claimButton = (x: Person) => x.page.getByRole("button", { name: /^Claim/ }).first();
const opensNames = async (c: Context, x: Person) => {
  await x.page.goto(`${c.sites}/shop/names`);
  await nameField(x).waitFor({ timeout: PAGE_MS });
};
const freeName = () => `e2e${Date.now().toString(36)}`.slice(0, 15);
/** Why nobody can register a NAME on the site, when the site says so of one that nobody has. */
async function namesOff(sites: string): Promise<string | null> {
  const lines = [{ asset: { chainId: sepolia.id, contract: SEPOLIA_NAMES, token: { kind: "token", tokenId: "1" } }, listing: { name: freeName() }, quantity: 1 }];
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
        blocked: v === "a" ? "test ETH and 100 test MANA on Sepolia" : v === "b" ? "a way to pay with Credits on Sepolia" : `a way to pay with Credits on Sepolia, and ${MOCK_CARD}`,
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
      v: "d", title: "a NAME that can't be registered", roles: { a: "looks for a NAME" },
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
    waits("a", "sell it, and buy it", NAME, "B has a NAME on sale", "A buys it", "A owns it on chain", { a: "buys the NAME" }),
    byEmail("b", "an email account opens one that is on sale", INBOX, ["A signs in with the code from the email", "The page asks for a web3 wallet"], "looks at a NAME"),
    waits("c", "transfer it", NAME, "A owns a NAME", "A transfers it to B", "B owns it on chain", { a: "owns the NAME" }),
    byEmail("d", "an email account transfers it", `${INBOX}, and ${NAME}`, ["A signs in with the code from the email", "A transfers it, in two transactions", "The other account owns it on chain"], "owns the NAME"),
  ]),
];

export const ON_ETHEREUM: readonly Scenario[] = [...BUY_LAND, ...LANDS, ...NAMES];
