// What a wallet should be asked on Sepolia about a LAND, and the rentals that only a run's windows see.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { encodeFunctionData, erc721Abi, parseAbi, parseEther, toHex, zeroHash, type Hex } from "viem";
import { sepolia } from "viem/chains";
import { askedToSend, askedToSign, CALLS, tokenWords, type Asked } from "./asked.mts";
import { AMOY_MANA, SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_RENTALS } from "./contracts.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { TWO_DAYS } from "./case.mts";
import { canRent, cantRent, heldFromSale, opensRent, pressed, sellsAndRents, overRentals, seesItsCount, rentalOf, saleAfterClaim, rentalEndsOnChain } from "./land.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { confirmedAt } from "./shop.mts";
import type { Context, Person } from "./scenarios.mts";
import { seesAllowance, seesApproval } from "./stage.mts";
import { showRental, stagedRental } from "./staged.mts";
import { accepts, cancels, claimsBack, letsSell, letsSpendMana, rents, rentsOut, signs, stopsMana, stopsRenting, rentalEnds, transfers } from "./stops.mts";

const [ME, OTHER, OPERATOR] = ["1", "2", "3"].map((n) => `0x${n.repeat(40)}` as Hex) as [Hex, Hex, Hex];
const at = (x: number, y: number) => ({ contract: SEPOLIA_LAND, tokenId: String((BigInt.asUintN(128, BigInt(x)) << 128n) | BigInt.asUintN(128, BigInt(y))) });
const [LAND, NEXT] = [at(-5, 12), at(-5, 13)];
it("checks staged rentals in the page and waits for the Shop's API as well after sending", async () => {
  for (const gas of [false, true]) {
    const c = { gas, sites: "https://shop.example" } as Context;
    const x = { name: "B", page: { goto: async () => { throw new Error("opened the page"); } } } as unknown as Person;
    const days = [{ days: 1, perDay: "1" }];
    const steps = [sellsAndRents(c, x, () => LAND, "2", days), canRent(c, x, () => LAND, days), cantRent(c, x, () => LAND)];
    for (const [i, step] of steps.entries()) {
      const reads: string[] = [];
      const tools = { wait: async (what: string) => { reads.push(what); } } as unknown as StepTools;
      await assert.rejects(step.run(tools), /opened the page/);
      assert.equal(reads.length, gas ? (i === 0 ? 2 : 1) : 0, step.name);
      if (gas) assert.match(reads.at(-1)!, i === 2 ? /stop offering it for rent/ : /offer it for rent/);
    }
  }
});

describe("a rented LAND that was on sale too", () => {
  /** What the page and the Shop's API answer each time they are read: whether they have it on sale, or nothing. */
  const run = async (t: TestContext, page: boolean[], api: (boolean | undefined)[]) => {
    const notes: string[] = [], left = [...api];
    let reads = 0;
    t.mock.method(globalThis, "fetch", async () => {
      reads++;
      const sale = left.length > 1 ? left.shift() : left[0];
      return Response.json({ data: sale === undefined ? [] : [{ nft: { owner: ME, name: "LAND" }, order: sale ? { price: "1" } : null }] });
    });
    const here = { goto: async () => {}, locator: () => ({ waitFor: async () => {} }), getByTestId: (id: string) => ({ waitFor: async () => {}, count: async () => Number(id === "land-buy" && (page.length > 1 ? page.shift() : page[0])) }) };
    confirmedAt.set(here as never, Date.now() - 90_000);
    const wait = async (what: string, probe: () => Promise<unknown>) => {
      for (let i = 0; i < 4; i++) { const got = await probe(); if (got !== undefined) return got; }
      throw new Error(`Timed out: ${what}`);
    };
    const step = heldFromSale({ gas: true, sites: "https://shop.example" } as Context, { name: "B", page: here } as unknown as Person, () => LAND);
    return { said: step.run({ wait, note: (n: string) => void notes.push(n) } as unknown as StepTools), notes, reads: () => reads };
  };
  it("waits for the Shop's API after the page, and says how long it took", async (t) => {
    const { said, notes, reads } = await run(t, [true, false], [true, undefined, false]);
    assert.equal(await said, "Neither its page nor the Shop's API has it on sale");
    assert.equal(reads(), 3);
    assert.match(notes.join(), /9\ds after the confirmation: it was late/);
  });
  it("isn't late when the API was right the first time it was asked", async (t) => {
    const { said, notes } = await run(t, [false], [undefined, false]);
    await said;
    assert.match(notes.join(), /already didn't have it on sale when it was first asked, 9\ds after/);
    assert.doesNotMatch(notes.join(), /late/);
  });
  it("fails while either still has it on sale, or the API says nothing", async (t) => {
    const late = await run(t, [false], [true]);
    await assert.rejects(late.said, /the Shop's API still has it on sale/);
    const page = await run(t, [true], [false]);
    await assert.rejects(page.said, /its page to stop offering it for sale/);
    assert.equal(page.reads(), 0);
    await assert.rejects((await run(t, [false], [undefined])).said, /Timed out: the Shop's API/);
  });
});

describe("the button to rent a LAND", () => {
  const terms = [{ days: 1, perDay: "1" }, { days: 7, perDay: "1" }];
  /** Its page: the Sale tab takes over after the rental is read, if `sale`. Counts the presses on the Rent tab and on the button. */
  const page = (sale: boolean, { perDay = "1", leaves = false, loads = 0 } = {}) => {
    const did = { tab: 0, rent: 0 };
    let tabs = false, view = "rent", url = "test:/land";
    const text: Record<string, string> = { "price-mana": perDay, "per-day": "/ day", "rent-days": "(1 or 7 days)" };
    const shown = { isVisible: async () => view === "rent" && loads-- <= 0, locator: (css: string) => ({ allInnerTexts: async () => [text[/__([\w-]+):/.exec(css)![1]!]!] }) };
    const tab = { isVisible: async () => tabs, getAttribute: async () => String(view === "rent"), click: async () => { did.tab++; view = "rent"; } };
    const rent = { click: async () => {
      if (sale && !tabs) { tabs = true; view = "sale"; }
      if (view !== "rent") throw new Error("Timeout");
      did.rent++;
      url += "/rent";
      if (leaves) throw new Error("Timeout");
    } };
    const box = { getByRole: () => tab, getByTestId: () => shown };
    return { did, x: { name: "B", page: { url: () => url, getByTestId: (id: string) => (id === "land-rent" ? rent : box) } } as unknown as Person };
  };
  it("is pressed on the Rent tab when the Sale tab loads after the rental", async () => {
    const { did, x } = page(true);
    await opensRent(x, terms);
    assert.deepEqual(did, { tab: 1, rent: 1 });
  });
  it("is pressed once when the LAND is only for rent, or its page leaves while it is pressed", async () => {
    for (const leaves of [false, true]) {
      const { did, x } = page(false, { leaves });
      await opensRent(x, terms);
      assert.deepEqual(did, { tab: 0, rent: 1 });
    }
  });
  it("is waited for while the page has no rent price yet, and no longer than that", async () => {
    const { did, x } = page(false, { loads: 2 });
    await opensRent(x, terms);
    assert.deepEqual(did, { tab: 0, rent: 1 });
    await assert.rejects(opensRent(page(false, { loads: 99 }).x, terms, 250), /The LAND shows no rent price/);
  });
  it("isn't pressed at another price", async () => {
    const { did, x } = page(false, { perDay: "2" });
    await assert.rejects(opensRent(x, terms), /The LAND shows/);
    assert.equal(did.rent, 0);
  });
});

const by = { from: ME, chain: sepolia.id };
const sends = (to: string, data: Hex, chain: number = sepolia.id) => askedToSend({ to, data }, { ...by, chain });
const call = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: CALLS, functionName, args } as never);

describe("a token's words", () => {
  it("are a LAND's coordinates, an Estate's number and a copy's own", () =>
    assert.deepEqual([tokenWords(SEPOLIA_LAND.toUpperCase().replace("X", "x"), LAND.tokenId), tokenWords(SEPOLIA_ESTATES, "18"), tokenWords(OTHER, (7n << 216n) + 12n)], ["the LAND -5,12", "the Estate 18", "token #12"]));
});

describe("what a wallet is asked on Sepolia", () => {
  it("is to pay for its own permission for the MANA, on that testnet", () => {
    const stops = letsSpendMana(SEPOLIA.marketplace, "2", "2", SEPOLIA);
    const lets = (mana: string) => call("approve", [SEPOLIA.marketplace, parseEther(mana)]);
    assert.equal(stops(sends(SEPOLIA_MANA, lets("2"))), "The wallet is asked to let Marketplace V3 spend its MANA, and to pay the gas, and declines");
    assert.throws(() => stops(sends(SEPOLIA_MANA, lets("3"))), /for at most 2 MANA/);
    assert.throws(() => stops(sends(AMOY_MANA, lets("2"))), /to let Marketplace V3 spend/);
    assert.throws(() => stops(sends(SEPOLIA_MANA, lets("2"), 80002)), /on chain 80002, and this run is on Sepolia/);
    const relayed = askedToSign({ domain: { verifyingContract: SEPOLIA_MANA }, types: {}, primaryType: "MetaTransaction", message: { functionSignature: lets("2") } }, by);
    assert.throws(() => stops(relayed), /and to pay the gas/);
    assert.match(stopsMana(SEPOLIA.marketplace, SEPOLIA)(sends(SEPOLIA_MANA, lets("0"))), /to stop letting/);
    assert.throws(() => stopsMana(SEPOLIA.marketplace, SEPOLIA)(sends(SEPOLIA_MANA, lets("1"))), /to stop letting/);
  });
  it("is to let one contract move its LAND, for a sale or for a rental", () => {
    const lets = (operator: Hex, on = true) => sends(SEPOLIA_LAND, call("setApprovalForAll", [operator, on]));
    assert.match(letsSell(SEPOLIA_LAND, true, undefined, SEPOLIA)(lets(SEPOLIA.marketplace)), /to let Marketplace V3 sell its LAND, and to pay the gas/);
    assert.match(letsSell(SEPOLIA_LAND, true, SEPOLIA_RENTALS, SEPOLIA)(lets(SEPOLIA_RENTALS)), /to let the Rentals contract rent out its LAND/);
    assert.throws(() => letsSell(SEPOLIA_LAND, true, SEPOLIA_RENTALS, SEPOLIA)(lets(SEPOLIA.marketplace)), /to let the Rentals contract/);
    assert.throws(() => letsSell(SEPOLIA_LAND, true, undefined, SEPOLIA)(lets(SEPOLIA.marketplace, false)), /to let Marketplace V3/);
    assert.throws(() => letsSell(SEPOLIA_ESTATES, true, undefined, SEPOLIA)(lets(SEPOLIA.marketplace)), /to let Marketplace V3/);
  });

  const nft = (t: { contract: string; tokenId: string }) => ({ assetType: 3n, contractAddress: t.contract as Hex, value: BigInt(t.tokenId), extra: "0x" as Hex });
  const mana = (wei: string, contract: string = SEPOLIA_MANA) => ({ assetType: 1n, contractAddress: contract as Hex, value: parseEther(wei), extra: "0x" as Hex });
  const trade = (sent: object[], received: object[]) => ({
    signer: OTHER, signature: "0x" as Hex,
    checks: { uses: 1n, expiration: 9n, effective: 1n, salt: zeroHash, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: zeroHash, allowedProof: [], externalChecks: [] },
    sent, received,
  });
  it("is to buy the LAND on the screen at its price, or to take an offer on it, and to pay the gas", () => {
    const listing = (t = LAND, price = "2", money: string = SEPOLIA_MANA) => sends(SEPOLIA.marketplace, call("accept", [[trade([{ ...nft(t), beneficiary: ME }], [{ ...mana(price, money), beneficiary: OTHER }])]]));
    const buys = accepts("listing", [{ asset: LAND, price: "2" }], true, SEPOLIA);
    assert.equal(buys(listing()), "The wallet is asked to accept a signed trade: 2 MANA for the LAND -5,12, and to pay the gas, and declines");
    for (const other of [listing(NEXT), listing(LAND, "3"), listing(LAND, "2", AMOY_MANA)]) assert.throws(() => buys(other), /for the one on the screen, at 2 MANA/);
    const offer = sends(SEPOLIA.marketplace, call("accept", [[trade([{ ...mana("2"), beneficiary: ME }], [{ ...nft(LAND), beneficiary: OTHER }])]]));
    assert.match(accepts("offer", [{ asset: LAND, price: "2" }], true, SEPOLIA)(offer), /to accept a signed trade/);
    assert.match(cancels(LAND, true, SEPOLIA)(sends(SEPOLIA.marketplace, call("cancelSignature", [[trade([{ ...nft(LAND), beneficiary: ME }], [])]]))), /to cancel a signed trade, and to pay the gas/);
    assert.throws(() => cancels(NEXT, true, SEPOLIA)(sends(SEPOLIA.marketplace, call("cancelSignature", [[trade([{ ...nft(LAND), beneficiary: ME }], [])]]))), /about the token on the screen/);
  });
  it("is to sign a listing of it, on Sepolia's marketplace", () => {
    const signsIt = (chain: number, contract: string = SEPOLIA.marketplace) =>
      askedToSign({ domain: { verifyingContract: contract }, types: {}, primaryType: "Trade", message: { checks: { uses: "1", expiration: String(Math.floor(Date.now() / 1000) + 86_400) }, sent: [nft(LAND)], received: [{ ...mana("2"), beneficiary: ME }] } }, { ...by, chain });
    const stops = signs("listing", LAND, "2", SEPOLIA);
    assert.match(stops(signsIt(sepolia.id)), /to sign a listing of the LAND -5,12 for 2 MANA.*in 1 days/);
    assert.throws(() => stops(signsIt(80002)), /this run is on Sepolia/);
    assert.throws(() => stops(signsIt(sepolia.id, AMOY.marketplace)), /on Marketplace V3/);
  });
  it("is to transfer it, from its owner to the address on the screen", () => {
    const moves = (to: Hex) => sends(SEPOLIA_LAND, call("safeTransferFrom", [ME, to, BigInt(LAND.tokenId)]));
    assert.match(transfers(LAND, ME, OTHER, true, SEPOLIA)(moves(OTHER)), /to transfer the LAND -5,12, and to pay the gas/);
    assert.throws(() => transfers(LAND, ME, OTHER, true, SEPOLIA)(moves(OPERATOR)), /to the address on the screen/);
  });

  const periods = [{ days: 1, perDay: "1" }, { days: 7, perDay: "1.5" }];
  type Terms = { contractAddress: string; tokenId: string; pricePerDay: string[]; maxDays: string[]; minDays: string[]; target: string; expiration: string };
  const listing = (over: Partial<Terms> = {}, contract: string = SEPOLIA_RENTALS): Asked =>
    askedToSign({
      domain: { name: "Rentals", chainId: sepolia.id, verifyingContract: contract }, types: {}, primaryType: "Listing",
      message: {
        signer: ME, contractAddress: LAND.contract, tokenId: LAND.tokenId, expiration: String(rentalEnds(Date.now())), indexes: ["0", "0", "0"],
        pricePerDay: [String(parseEther("1")), String(parseEther("1.5"))], maxDays: ["1", "7"], minDays: ["1", "7"], target: `0x${"0".repeat(40)}`, ...over,
      },
    }, by);
  it("is to sign a rental listing of it, with its periods, for anyone", () => {
    const stops = rentsOut(LAND, periods);
    assert.match(stops(listing()), /to sign a rental listing of the LAND -5,12 for 1 or 1.5 MANA a day, and declines. It would end in 3[01] days/);
    assert.match(rentsOut(LAND, [...periods].reverse())(listing()), /rental listing/);
    assert.throws(() => stops(listing({ tokenId: NEXT.tokenId })), /about the LAND on the screen/);
    assert.throws(() => stops(listing({ contractAddress: SEPOLIA_ESTATES })), /about the LAND on the screen/);
    assert.throws(() => stops(listing({ pricePerDay: ["1", String(parseEther("1.5"))] })), /for 1 days at 1 MANA a day and 7 days/);
    assert.throws(() => stops(listing({ maxDays: ["1", "30"] })), /7 days at 1.5/);
    assert.throws(() => stops(listing({ minDays: ["1", "1"] })), /7 days at 1.5/);
    assert.throws(() => stops(listing({ target: OTHER })), /for anyone to rent/);
    const DAY = 86_400;
    for (const off of [1, -1, 7 * DAY, -7 * DAY, -29 * DAY, 335 * DAY]) assert.throws(() => stops(listing({ expiration: String(rentalEnds(Date.now()) + off) })), /the end date that the form comes with/, String(off));
    assert.throws(() => stops(listing({ expiration: "1" })), /the end date that the form comes with/);
    // A price, a shortest or a longest stay with nothing beside it.
    const wei = [1, 1.5, 9].map((n) => String(parseEther(String(n))));
    for (const over of [{ pricePerDay: wei }, { minDays: ["1", "7", "1"] }, { minDays: ["1"] }, { maxDays: ["1", "7", "30"] }]) assert.throws(() => stops(listing(over)), /for 1 days at 1 MANA a day and 7 days/);
    assert.throws(() => stops(listing({}, OTHER)), /on the Rentals contract/);
  });
  it("ends a rental at the last second of a day, here", () => {
    const opened = new Date(2026, 0, 31, 23, 59).getTime();
    assert.equal(rentalEnds(opened) * 1000, new Date(2026, 2, 2, 23, 59, 59).getTime());
    assert.equal(rentalEnds(opened + 60_000) - rentalEnds(opened), 86_400);
  });
  it("is to rent it from its owner, for the days, the price and the operator on the screen", () => {
    const rentsIt = ({ signer = OTHER, t = LAND, index = 1n, days = 7n, operator = OPERATOR }: { signer?: Hex; t?: typeof LAND; index?: bigint; days?: bigint; operator?: Hex } = {}) =>
      sends(SEPOLIA_RENTALS, call("acceptListing", [{ signer, contractAddress: t.contract, tokenId: BigInt(t.tokenId), expiration: 9n, indexes: [0n, 0n, 0n], pricePerDay: [parseEther("1"), parseEther("1.5")], maxDays: [1n, 7n], minDays: [1n, 7n], target: `0x${"0".repeat(40)}`, signature: "0x" }, operator, index, days, zeroHash]));
    const stops = rents(LAND, OTHER, periods[1]!, OPERATOR);
    assert.equal(stops(rentsIt()), "The wallet is asked to rent the LAND -5,12 for 7 days, and to pay the gas, and declines");
    for (const other of [rentsIt({ signer: ME }), rentsIt({ t: NEXT })]) assert.throws(() => stops(other), /from its owner/);
    for (const other of [rentsIt({ index: 0n }), rentsIt({ days: 1n })]) assert.throws(() => stops(other), /for 7 days at 1.5 MANA a day/);
    assert.throws(() => stops(rentsIt({ operator: ME })), /with the operator on the screen/);
  });
  it("is to take its rental down, or to claim it, and no other LAND", () => {
    const [takes, claims] = [(t = LAND) => sends(SEPOLIA_RENTALS, call("bumpAssetIndex", [t.contract, BigInt(t.tokenId)])), (...ts: (typeof LAND)[]) => sends(SEPOLIA_RENTALS, call("claim", [ts.map((t) => t.contract), ts.map((t) => BigInt(t.tokenId))]))];
    assert.match(stopsRenting(LAND)(takes()), /to take down every rental listing of the LAND -5,12/);
    assert.match(claimsBack(LAND)(claims(LAND)), /to claim back the LAND -5,12, and to pay the gas/);
    assert.throws(() => stopsRenting(LAND)(takes(NEXT)), /about the LAND -5,12/);
    assert.throws(() => stopsRenting(LAND)(claims(LAND)), /to take down/);
    assert.throws(() => claimsBack(LAND)(claims(NEXT)), /about the LAND -5,12/);
    assert.throws(() => claimsBack(LAND)(claims(LAND, NEXT)), /about the LAND -5,12/);
    assert.throws(() => claimsBack(LAND)(sends(SEPOLIA_RENTALS, call("claim", [[LAND.contract], [LAND, NEXT].map((t) => BigInt(t.tokenId))]))), /about the LAND -5,12/);
  });
});

/** A person whose page and wallet read what is staged. */
const window = (holds = true) => {
  type Route = [(url: URL) => boolean, (route: unknown) => Promise<unknown>];
  const routes: Route[] = [];
  const reads: ((chainId: number, to: string, data: Hex) => Hex | null)[] = [];
  const x = { name: "B", address: ME, wallet: { holds, reads }, page: { route: async (...r: Route) => void routes.unshift(r), unroute: async () => {} } } as unknown as Person;
  /** What the page gets from the RPC at `url`, or null when it goes on to the real one. */
  const rpc = async (url: string, to: string, data: Hex) => {
    for (const [matches, handler] of routes) {
      if (!matches(new URL(url))) continue;
      let said: { json: { result: Hex } } | undefined;
      await handler({ request: () => ({ url: () => url, method: () => "POST", postDataJSON: () => ({ id: 1, method: "eth_call", params: [{ to, data }, "latest"] }) }), fallback: async () => {}, fulfill: async (r: typeof said) => void (said = r) });
      if (said) return said.json.result;
    }
    return null;
  };
  const wallet = (chainId: number, to: string, data: Hex) => reads.map((r) => r(chainId, to, data)).find((r) => r !== null) ?? null;
  return { x, rpc, wallet };
};
const RPCS = ["https://shop.example/rpc/sepolia", "https://ethereum-sepolia-rpc.publicnode.com/"];
const [YES, HALF] = [toHex(1, { size: 32 }), toHex(500n, { size: 32 })];

describe("a permission that only the run's windows see", () => {
  const approved = (owner: Hex, operator: string) => encodeFunctionData({ abi: erc721Abi, functionName: "isApprovedForAll", args: [owner, operator as Hex] });
  it("is there wherever the page reads it: the site's RPC, the public one and the wallet", async () => {
    const { x, rpc, wallet } = window();
    await seesApproval(x, SEPOLIA, { contract: SEPOLIA_LAND, owner: OTHER, operator: SEPOLIA_RENTALS });
    const asked = approved(OTHER, SEPOLIA_RENTALS);
    assert.deepEqual([...(await Promise.all(RPCS.map((url) => rpc(url, SEPOLIA_LAND, asked)))), wallet(sepolia.id, SEPOLIA_LAND, asked)], [YES, YES, YES]);
    assert.deepEqual([wallet(80002, SEPOLIA_LAND, asked), await rpc("https://rpc.decentraland.org/amoy", SEPOLIA_LAND, asked)], [null, null], "not on Amoy");
    assert.deepEqual(await Promise.all([rpc(RPCS[0]!, SEPOLIA_ESTATES, asked), rpc(RPCS[0]!, SEPOLIA_LAND, approved(ME, SEPOLIA_RENTALS)), rpc(RPCS[0]!, SEPOLIA_LAND, approved(OTHER, SEPOLIA.marketplace))]), [null, null, null]);
  });
  it("can be an amount of MANA", async () => {
    const { x, wallet } = window();
    await seesAllowance(x, SEPOLIA.marketplace, 500n, SEPOLIA);
    const allowance = (spender: string) => encodeFunctionData({ abi: parseAbi(["function allowance(address, address) view returns (uint256)"]), args: [ME, spender as Hex] });
    assert.deepEqual([wallet(sepolia.id, SEPOLIA_MANA, allowance(SEPOLIA.marketplace)), wallet(sepolia.id, SEPOLIA_MANA, allowance(SEPOLIA_RENTALS))], [HALF, null]);
  });
  it("shows the owner's window what the bidder allowed, and nothing of its own", async () => {
    const { x, wallet } = window();
    await seesAllowance(x, SEPOLIA.marketplace, 500n, SEPOLIA, { address: OTHER } as unknown as Person);
    const allowance = (owner: Hex) => encodeFunctionData({ abi: parseAbi(["function allowance(address, address) view returns (uint256)"]), args: [owner, SEPOLIA.marketplace as Hex] });
    assert.deepEqual([wallet(sepolia.id, SEPOLIA_MANA, allowance(OTHER)), wallet(sepolia.id, SEPOLIA_MANA, allowance(ME))], [HALF, null]);
  });
  it("is refused where the wallet sends for real", () => assert.rejects(seesAllowance(window(false).x, SEPOLIA.marketplace, 1n, SEPOLIA), /only staged in a run that sends nothing/));
});

describe("a rental that only the run's windows see", () => {
  const counts: Record<string, bigint> = { getContractIndex: 1n, getSignerIndex: 2n, getAssetIndex: 3n };
  const owner = { name: "A", address: OTHER, wallet: { holds: true } } as unknown as Person;
  const c = { a: owner, chain: { chain: sepolia, readContract: async ({ functionName }: { functionName: string }) => counts[functionName] } } as unknown as Context;
  const row = (t: { contract: string; tokenId: string }) => ({ nft: { contractAddress: t.contract, tokenId: t.tokenId, owner: OTHER, openRentalId: null as string | null }, rental: null as unknown });
  const shown = async (rental: Awaited<ReturnType<typeof stagedRental>>) => {
    let handler!: (route: unknown) => Promise<unknown>;
    let off = 0;
    const page = { route: async (_m: unknown, h: typeof handler) => void (handler = h), unroute: async () => void off++ };
    const takeAway = await showRental(page as never, rental);
    let body!: { data: ReturnType<typeof row>[] };
    await handler({ fetch: async () => ({ ok: () => true, json: async () => ({ data: [row(LAND), row(NEXT)] }) }), fulfill: async (r: { json: typeof body }) => void (body = r.json) });
    await takeAway();
    assert.equal(off, 1);
    return body.data;
  };
  it("is open at its periods, and nobody could take it on chain", async () => {
    const rental = await stagedRental(c, owner, LAND, [{ days: 1, perDay: "1" }, { days: 7, perDay: "2" }]);
    assert.deepEqual([rental.nonces, rental.lessor, rental.status, rental.tenant, rental.startedAt], [["1", "2", "3"], OTHER, "open", null, null]);
    assert.deepEqual(rental.periods, [{ minDays: 1, maxDays: 1, pricePerDay: String(parseEther("1")) }, { minDays: 7, maxDays: 7, pricePerDay: String(parseEther("2")) }]);
    assert.match(rental.signature as string, /^0x(00){64}1b$/);
    const [it_, another] = await shown(rental);
    assert.deepEqual([it_!.rental, it_!.nft.openRentalId, it_!.nft.owner], [rental, rental.id, OTHER]);
    assert.deepEqual([another!.rental, another!.nft.openRentalId], [null, null]);
  });
  it("is held by the Rentals contract once someone took it", async () => {
    const rental = await stagedRental(c, owner, LAND, [{ days: 1, perDay: "1" }], { rented: { by: { name: "B", address: ME } as Person, ago: 172_800_000 } });
    assert.deepEqual([rental.status, rental.tenant, rental.rentedDays], ["executed", ME, 1]);
    assert.ok((rental.startedAt as number) + 86_400_000 < Date.now());
    const [it_] = await shown(rental);
    assert.deepEqual([it_!.nft.owner, it_!.nft.openRentalId], [SEPOLIA_RENTALS, null]);
  });
  it("is another one after its owner took the first down, on chain too", async () => {
    const rental = await stagedRental(c, owner, LAND, [{ days: 1, perDay: "2" }], { after: 1 });
    assert.deepEqual(rental.nonces, ["1", "2", "4"]);
    const { x, rpc, wallet } = window();
    await seesItsCount(x, rental);
    const count = (t: typeof LAND) => encodeFunctionData({ abi: parseAbi(["function getAssetIndex(address, uint256, address) view returns (uint256)"]), args: [t.contract as Hex, BigInt(t.tokenId), OTHER] });
    assert.deepEqual([await rpc(RPCS[0]!, SEPOLIA_RENTALS, count(LAND)), wallet(sepolia.id, SEPOLIA_RENTALS, count(NEXT))], [toHex(4, { size: 32 }), null]);
  });
  it("is refused where the wallets send for real", () => assert.rejects(stagedRental({ ...c, a: { ...owner, wallet: { holds: false } } as never }, owner, LAND, []), /sends nothing/));
});

describe("claiming the LAND that was on sale when rented", () => {
  it("waits for the end of this parcel's rental on chain", async () => {
    const end = BigInt(Math.floor(Date.now() / 1000) + 86_400);
    let shown = 0;
    const clock = { setFixedTime: (ms: number) => { shown = ms; } };
    let timestamp = end;
    const chain = {
      readContract: async ({ args }: { args: unknown[] }) => {
        assert.deepEqual(args, [LAND.contract, BigInt(LAND.tokenId)]);
        return [ME, OTHER, end];
      },
      getBlock: async () => ({ timestamp: timestamp++ }),
    };
    const c = { a: { address: ME, page: { clock } }, b: { address: OTHER }, chain } as unknown as Context;
    const s = { wait: async (_: string, probe: () => Promise<unknown>) => {
      assert.equal(await probe(), undefined);
      return probe();
    } } as unknown as StepTools;
    await rentalEndsOnChain(c, () => LAND).run(s);
    assert.equal(timestamp, end + 2n);
    assert.equal(shown, Number(end + 1n) * 1000);
  });

  it("blocks within the regular index wait if the operator never moves the clock", async () => {
    const chain = { readContract: async () => [ME, OTHER, 100n] };
    const c = { a: { address: ME }, b: { address: OTHER }, chain } as unknown as Context;
    const run = (error?: Error) => rentalEndsOnChain(c, () => LAND).run({
      wait: async (what: string, _: unknown, ms: number) => {
        assert.ok(ms <= 5 * 60_000);
        throw error ?? new Error(`Timed out: ${what}`);
      },
    } as unknown as StepTools);
    await assert.rejects(run(), (e) => e instanceof Waiting && e.message === TWO_DAYS);
    await assert.rejects(run(new Error("RPC failed")), /RPC failed/);
  });

  it("presses the owner's button by its whole name", async () => {
    const visit = (names: string[], wanted: string) => {
      type Asked = { name: string; exact?: boolean };
      const found = (role: string, { name, exact }: Asked) => (role === "button" ? names : []).filter((n) => (exact ? n === name : n.toLowerCase().includes(name.toLowerCase())));
      const locator = (hits: string[]): unknown => ({ hits, or: (other: { hits: string[] }) => locator([...hits, ...other.hits]), first: () => hits[0] });
      return pressed({ getByRole: (role: string, asked: Asked) => locator(found(role, asked)) } as never, wanted) as unknown;
    };
    for (const other of ["Remove rent listing", "Edit rent listing", "List for rent again"]) assert.equal(visit([other], "Rent"), undefined);
    assert.equal(visit(["Edit rent listing", "Rent"], "Rent"), "Rent");
  });

  it("reports both prices independently, also when only one surface offers the sale", async (t) => {
    let offered = false;
    let price: string | null = null;
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{
      nft: { owner: ME }, order: price ? { price: String(parseEther(price)), status: "open" } : null,
    }] }));
    const locator = (id: string) => ({
      waitFor: async () => {},
      first: () => locator(id),
      or: () => locator(id),
      isVisible: async () => offered && ["land-price", "land-buy"].includes(id),
      innerText: async () => "2 MANA",
    });
    const page = { goto: async () => {}, locator, getByTestId: locator };
    const chain = { getBlockNumber: async () => 1n, readContract: async () => ME };
    const c = { a: { address: ME }, b: { name: "B", page }, sites: "https://shop.example", chain } as unknown as Context;
    const s = { wait: (_: string, probe: () => Promise<unknown>) => probe() } as unknown as StepTools;
    const step = saleAfterClaim(c, () => LAND);
    for (offered of [false, true]) for (price of [null, "1.5"]) {
      const result = await step.run(s);
      assert.equal(result, `Page: ${offered ? "2 MANA, Buy shown" : "not listed"}. Shop API: ${price ? "open at 1.5 MANA" : "no order"}.`);
    }
  });
});

describe("overRentals", () => {
  it("names the LANDs whose days are over, of that owner alone, and no Estate", async (t) => {
    const ago = (days: number) => Date.now() - days * 86_400_000;
    const asked: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      asked.push(url);
      return Response.json({ data: { results: [{ tokenId: "1", startedAt: ago(1.1), rentedDays: 1 }, { tokenId: "2", startedAt: ago(1.1), rentedDays: 7 }, { tokenId: "3", startedAt: null, rentedDays: null }].map((r) => ({ ...r, contractAddress: SEPOLIA_LAND })).concat({ tokenId: "4", startedAt: ago(1.1), rentedDays: 1, contractAddress: SEPOLIA_ESTATES as never }) } });
    });
    assert.deepEqual(await overRentals("https://shop.example", OTHER), [{ contract: SEPOLIA_LAND, tokenId: "1" }]);
    assert.match(asked[0]!, new RegExp(`rentals-listings\\?lessor=${OTHER}&status=executed`));
  });
  it("fails when the Shop doesn't say", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    await assert.rejects(overRentals("https://shop.example", OTHER), /doesn't say/);
  });
});

describe("rentalOf", () => {
  it("finds a LAND's rental once it is taken too, which the Shop tells of only when it is asked", async (t) => {
    let has: string | null = "open";
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const wanted = new URL(url).searchParams.getAll("rentalStatus");
      return Response.json({ data: [{ rental: has && (wanted.length ? wanted : ["open"]).includes(has) ? { status: has } : null }] });
    });
    const now = () => rentalOf("https://testnet.example.com", { contract: SEPOLIA_LAND, tokenId: "7" });
    assert.equal((await now())?.status, "open");
    has = "executed";
    assert.equal((await now())?.status, "executed");
    has = null;
    assert.equal(await now(), null);
  });
});
