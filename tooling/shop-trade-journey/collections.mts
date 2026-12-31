// Makes the two collections that the creator's use cases need, through the site's own Create pages, with a testnet-only
// wallet of their own.
//
// It sends nothing unless it is told to: it goes as far as the first request that costs something, and the wallet declines.
// Drafts are saved on the site either way, and the terms and the contact email may be too (README.md). It does what comes next
// for each collection, so it runs twice, with a curator's approval in between: the first run publishes them, and the second one
// puts their items on sale.
//
//   E2E_ENV_FILE=<private file> node collections.mts                goes up to the first request, and declines
//   E2E_ENV_FILE=<private file> node collections.mts --spend-gas    sends for real
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { erc20Abi, formatEther, parseAbi, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { leaked, openActor, signIn, type Actor } from "./lib/actor.mts";
import { launchWithGraphics } from "./lib/browser.mts";
import { AMOY_COLLECTION_MANAGER, AMOY_MANA } from "./lib/contracts.mts";
import { creatorCollections } from "./lib/creator.mts";
import { addsItem, seedModel, asksToPublish, COMMON_SUPPLY, COVER_EMAIL, hasArrived, isInReview, isPublished, onSale, opensCollection, putsOnSale, readsAnswers, rowOf, takesFurther, type Found, type NewCollection, type NewItem } from "./lib/create.mts";
import { journeyEnv, taggedInbox } from "./lib/env.mts";
import { COVER_ADDRESSES, Evidence, newFolder, runFolder, untraced, type Asks, type Stops, type StepTools } from "./lib/evidence.mts";
import { amountFrom, clientAt, fundsOf, loopbackAnvil, planTopUps, readFees, relayBalance, topUp, type ChainClient } from "./lib/funding.mts";
import { capAmoy, gweiNow } from "./lib/fees.mts";
import { ledger, nothingSent, type Account } from "./lib/ledger.mts";
import { modeOf, tooDear } from "./lib/mode.mts";
import { AMOY } from "./lib/places.mts";
import { maskAddresses, outcome, plainError, spendOf, totalGas, type Part, type RunRecord } from "./lib/report.mts";
import { seesMana } from "./lib/stage.mts";
import { either, letsSpendMana, opensSales, publishes, sellsNew } from "./lib/stops.mts";
import { checkSite, remoteOrigin, type Site } from "./lib/target.mts";
import { keyFrom } from "./lib/wallet.mts";

/** What publishing an item costs on the testnet, in MANA, and the most that this lets the site take for one. */
const FEE = 1;
const MOST_FEE = 1.1;
/** What the relay needs to pay for a publication, in POL, with some to spare. */
const RELAY_POL = 0.6;
const CREATOR = "Creator";

type Setup = { site: Site; amoy: ChainClient; rpc?: string; keys: { treasury: Hex; creator: Hex }; email: string; maxPol: number; gas: boolean; runs: string };
type Next = { name: string; part: Part; actor?: string; run: (s: StepTools) => Promise<string>; /** In order; without gas, the first of them ends the run. */ asks?: Stops[]; maybe?: Stops };

async function makes(o: Setup, wanted: NewCollection): Promise<RunRecord> {
  const { origin, commit, payTo } = o.site;
  const started = new Date();
  const dir = newFolder(join(o.runs, runFolder(wanted.name.toLowerCase().replaceAll(" ", "-"), started)));
  const { address } = privateKeyToAccount(o.keys.creator);
  const accounts: Account[] = [
    { who: "The treasury", address: privateKeyToAccount(o.keys.treasury).address },
    { who: "The creator", address },
    ...(payTo ? [{ who: "The relay", address: payTo, shared: true }] : []),
  ];
  const [relayAround, balances] = await Promise.all([relayBalance(o.amoy, payTo), o.gas ? null : ledger(o.amoy, accounts)]);
  const browser = await launchWithGraphics();
  try {
    // A call goes to the relay, which pays: the wallet never sends one itself.
    const creator: Actor = await openActor(browser, { name: CREATOR, key: o.keys.creator, allowedTo: [], sites: origin, videoDir: dir, initScript: `${COVER_ADDRESSES};${COVER_EMAIL}`, holds: !o.gas });
    const { page } = creator;
    // A trace would hold the contact's address, as it is typed and as it is sent.
    untraced.add(page);
    const factsOf = readsAnswers(page);
    const run: RunRecord = {
      scenario: "collections", uc: wanted.name, title: "A collection for the creator's use cases",
      note: "Makes what the creator's use cases need. It is no use case itself.",
      site: origin, commit, startedAt: started.toISOString(), endedAt: null, planned: [], steps: [],
      windows: [{ name: CREATOR, role: "makes its collections", address }],
    };
    const evidence = new Evidence(dir, run, (txs) => readFees(o.amoy, txs), o.maxPol);
    await evidence.film([creator]);
    const does = async ({ name, part, actor = CREATOR, run: work, asks = [], maybe }: Next) => {
      run.planned.push({ name, part });
      const may: Asks = [...(maybe ? [{ maybe }] : []), ...asks];
      await evidence.step(name, actor, work, "ends", asks.length ? either(...(maybe ? [maybe] : []), ...asks) : undefined, may);
    };
    let found: Found | undefined;
    try {
      await does({ name: "The creator signs in", part: "given", run: async (s) => (await signIn(creator, origin, 5_000, s), "") });
      await does({
        name: "Its collection has its items", part: "given",
        async run(s) {
          const { made, ...it } = await opensCollection(page, origin, wanted.name, s);
          found = it;
          const added: string[] = [];
          for (const item of wanted.items) {
            await page.getByTestId("item-row").or(page.getByTestId("collection-empty")).first().waitFor({ timeout: 60_000 });
            if (await rowOf(page, item.name).count()) continue;
            if (it.status !== "draft") throw new Error(`“${item.name}” is missing, and the collection is ${it.status} already`);
            await addsItem(page, item, readFileSync(seedModel(item)), s);
            added.push(item.name);
          }
          return `${made ? "It is a new draft" : it.status === "draft" ? "It is a draft" : `It is ${it.status.replaceAll("_", " ")}`}${added.length ? `, now with ${added.map((n) => `“${n}”`).join(", ")}` : ", with all its items"}`;
        },
      });
      if (!found) throw new Error("the collection was never opened");
      const facts = factsOf(found.id);
      /** Tells the report which permissions the wallet gave in a step. */
      const permissions = (s: StepTools) => {
        const from = creator.wallet.bound.length;
        return () => creator.wallet.bound.slice(from).filter((a) => ["approve", "setMinters"].includes(a.call?.name ?? "")).forEach(() => s.permission());
      };
      const next = await takesFurther(wanted.name, found.status, {
        async arrives() {
          let status = "";
          await does({
            name: "An earlier publication arrives, or the site takes another one", part: "given",
            async run(s) {
              status = await hasArrived(page, s);
              return ["draft", "publishing"].includes(status) ? "It never arrived, and the site takes another one" : "It arrived";
            },
          });
          return status;
        },
        onChain: async () => !!facts.contract && !!(await o.amoy.getCode({ address: facts.contract as Hex })),
        async publishes() {
          const needs = parseEther((wanted.items.length * MOST_FEE).toFixed(2));
          if (o.gas) await does(funds(o, address, needs));
          else if ((await fundsOf(o.amoy, address)).mana < needs) {
            // The page offers no payment to a wallet that can't make it.
            await seesMana(page, address, needs);
            run.note += ` The creator can't pay the fee yet, so its window shows ${formatEther(needs)} MANA that it doesn't hold.`;
            await page.reload();
          }
          const [fee, most] = [wanted.items.length * FEE, wanted.items.length * MOST_FEE].map((n) => n.toFixed(2)) as [string, string];
          let status = "";
          await does({
            // One step: no limit on the gas may close the window before the page has asked for the review.
            name: "The creator publishes it, and the site asks a curator to review it", part: "when",
            maybe: letsSpendMana(AMOY_COLLECTION_MANAGER, fee, most),
            asks: [publishes(wanted.name, address, wanted.items.length)],
            async run(s) {
              const gave = permissions(s);
              await asksToPublish(page, o.email, s);
              status = await isPublished(page, s).finally(gave);
              if (status === "under_review") await isInReview(facts, s);
              if (!facts.terms) throw new Error("it was published, and the site never recorded the terms");
              s.note(`The Collection Manager may still take ${await stillTakes(o.amoy, address)} MANA from the creator: the site asks for a little more than the fee`);
              return "accepted publishing terms, with an address of the tests' inbox as the contact";
            },
          });
          return status;
        },
        inReview: () => does({ name: "A curator is asked to review it", part: "then", run: async (s) => (await isInReview(facts, s), "") }),
        async sells() {
          await does({ name: "It is approved on the chain, as the creator's", part: "given", run: () => isApproved(o.amoy, facts.contract, address) });
          const forSale = wanted.items.filter((i): i is NewItem & { credits: number } => i.credits !== undefined);
          const already = await onSale(page, wanted.items, facts.items);
          for (const item of forSale) {
            if (already.has(item.name)) continue;
            const itemId = facts.items.get(item.name);
            if (!facts.contract || !itemId) throw new Error(`the site doesn't say which number “${item.name}” has in its collection`);
            await does({
              name: `The creator puts “${item.name}” on sale for ${item.credits === 1 ? "a Credit" : `${item.credits} Credits`}`, part: "when",
              maybe: opensSales(facts.contract),
              asks: [sellsNew({ contract: facts.contract, itemId }, item.credits, COMMON_SUPPLY)],
              async run(s) {
                const gave = permissions(s);
                await putsOnSale(page, item, s).finally(gave);
                return `Item ${itemId} of ${facts.contract}`;
              },
            });
          }
          // The address is a contract's, so it is said whole.
          console.log(`“${wanted.name}” is ${facts.contract}: ${[...facts.items].map(([name, id]) => `${id} “${name}”`).join(", ")}`);
        },
      });
      if (next === "waits") {
        run.planned.push({ name: "A curator approves it", part: "when" });
        run.blocked = "a curator has to approve it; then run this again";
      }
    } catch (e) {
      // A step has already said why, in the log and in the report.
      if (run.steps.every((s) => s.ok)) {
        run.planned.push({ name: "What comes next", part: "after" });
        await evidence.step("What comes next", CREATOR, () => Promise.reject(e as Error)).catch(() => {});
      }
    } finally {
      if (found && factsOf(found.id).terms && !run.steps.at(-1)!.ok) run.note += " The site recorded that the creator accepted the publishing terms.";
      const around = await relayAround(run.steps.flatMap((s) => s.tx));
      await evidence.close(async (r) => {
        if (balances) r.unsent = await nothingSent(balances, leaked([creator]));
        else r.spend = spendOf(r, ["the relay", "the treasury"]).map((s) => (s.payer === "the relay" ? { ...s, ...around } : s));
      });
      console.log(`${wanted.name} = ${outcome(run)}${run.unsent?.moved ? `, ${maskAddresses(run.unsent.moved)}` : ""}${run.late ? `, asked once it was over: ${maskAddresses(run.late)}` : ""}: ${join(dir, "report.html")}`);
    }
    return run;
  } finally {
    await browser.close();
  }
}

/** The treasury gives the creator the fee, and no POL: the relay pays for its calls. */
const funds = (o: Setup, address: Hex, needs: bigint): Next => ({
  name: "The creator can pay the fee", part: "given", actor: "Treasury",
  async run(s) {
    const plan = planTopUps([{ to: address, name: "The creator", funds: await fundsOf(o.amoy, address), needs }], { gas: 0n, mana: 0n });
    if (plan.length) await topUp(o.amoy, o.keys.treasury, plan, (hash) => s.dispatched(hash, "the treasury"), o.rpc);
    return `It holds ${formatEther((await fundsOf(o.amoy, address)).mana)} MANA`;
  },
});

/** What is left of the permission to take the fee, in MANA. */
const stillTakes = async (amoy: ChainClient, creator: Hex) => formatEther(await amoy.readContract({ address: AMOY_MANA, abi: erc20Abi, functionName: "allowance", args: [creator, AMOY_COLLECTION_MANAGER] }));

const COLLECTION = parseAbi(["function isApproved() view returns (bool)", "function creator() view returns (address)"]);
async function isApproved(amoy: ChainClient, contract: string | undefined, creator: Hex): Promise<string> {
  if (!contract) throw new Error("the site doesn't say which contract it has");
  const at = { address: contract as Hex, abi: COLLECTION };
  const [approved, owner] = await Promise.all([amoy.readContract({ ...at, functionName: "isApproved" }), amoy.readContract({ ...at, functionName: "creator" })]);
  if (owner.toLowerCase() !== creator.toLowerCase()) throw new Error("its contract says that it is someone else's");
  if (!approved) throw new Error("its contract says that it isn't approved");
  return `Its contract is ${contract}`;
}

export async function runCollections<T>(collections: readonly T[], gas: boolean, make: (wanted: T) => Promise<RunRecord>) {
  if (!gas) return Promise.all(collections.map(wanted => make(wanted)));
  const runs: RunRecord[] = [];
  for (const wanted of collections) {
    const run = await make(wanted);
    if (run.late) throw new Error("Check the last collection before continuing. " + maskAddresses(run.late));
    if (!run.spend || !Number.isFinite(totalGas(run.spend)))
      throw new Error("Collection cost unknown. Check the last run before starting another collection.");
    runs.push(run);
  }
  return runs;
}

async function main(): Promise<boolean> {
  const { gas, maxGwei, names, plan, picks } = modeOf(process.argv.slice(2));
  if (names.length || plan || Object.keys(picks).length) throw new Error("usage: node collections.mts [--spend-gas] [--max-gwei 90]");
  capAmoy(maxGwei);
  const env = journeyEnv();
  const keys = { treasury: keyFrom(env, "E2E_TREASURY_KEY"), creator: keyFrom(env, "E2E_CREATOR_KEY") };
  // The use cases need a creator that is neither their seller nor their buyer.
  const others = [keys.treasury, keyFrom(env, "E2E_SELLER_KEY"), keyFrom(env, "E2E_BUYER_KEY")].map((key) => privateKeyToAccount(key).address);
  if (others.includes(privateKeyToAccount(keys.creator).address)) throw new Error("the creator must be a wallet of its own");
  const o: Setup = {
    keys, gas,
    email: taggedInbox(env.E2E_INBOX_ADDRESS, "creator"),
    amoy: clientAt(AMOY, env.E2E_RPC_AMOY),
    ...(env.E2E_RPC_AMOY ? { rpc: env.E2E_RPC_AMOY } : {}),
    maxPol: Number(formatEther(amountFrom(env, "E2E_MAX_POL", "0.5", 2))),
    runs: env.E2E_RUNS_DIR ?? fileURLToPath(new URL("../../state/shop-trade-journey/runs", import.meta.url)),
    site: await checkSite(remoteOrigin(env.E2E_REMOTE_ORIGIN)),
  };
  console.log(`${o.site.origin} at ${o.site.commit.slice(0, 10)}, settling on Amoy. ${gas ? "This run sends for real and spends gas" : "This run sends nothing"}`);
  const local = env.E2E_LOCAL_SHOP === "1";
  if (local && (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(o.site.origin).hostname) ||
      !await loopbackAnvil(o.amoy, AMOY.chain.id)))
    throw new Error("The local collections need the loopback Shop and its Amoy fork");
  const collections = creatorCollections(local);
  const runs = await runCollections(collections, gas, async wanted => {
    if (!gas) return makes(o, wanted);
    const left = o.site.payTo ? Number(formatEther(await o.amoy.getBalance({ address: o.site.payTo }))) : Infinity;
    if (left < RELAY_POL) throw new Error(`the relay has ${left.toFixed(3)} POL left, and this starts nothing with it under ${RELAY_POL}`);
    const dear = tooDear(await gweiNow(AMOY.chain.id, o.amoy), maxGwei);
    if (dear) throw new Error(dear);
    return makes(o, wanted);
  });
  return runs.every((r) => ["passed", "held", "blocked"].includes(outcome(r)));
}

if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  process.on("unhandledRejection", (e) => {
    console.error(`\nA promise that nobody waited for failed: ${maskAddresses(plainError(e))}`);
    process.exitCode = 1;
  });
  main().then(
    (ok) => {
      if (!ok) process.exitCode = 1;
    },
    (e: unknown) => {
      console.error(`\n${maskAddresses(plainError(e))}`);
      process.exitCode = 1;
    },
  );
}
