import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chosen, guardRelays, windowSettings } from "../scenario.mts";
import { paidPhase } from "./email-rental.mts";
import { runCollections } from "../collections.mts";
import { openActor } from "./actor.mts";
import { CASES } from "./cases.mts";
import { emailBudget } from "./email-budget.mts";
import { onePurchase } from "./email-cases.mts";
import { maskBatch } from "./masks.mts";
import { modeOf } from "./mode.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { SCENARIOS } from "./scenarios.mts";
import { spendOf, type RunRecord } from "./report.mts";

const row = (id: string) => CASES.find(s => s.id === id)!;
const origin = "https://shop.example";

test("the email guard follows the starting network even when the transfer settles on Polygon", async () => {
  const scenario = row("UC-20w");
  assert.equal(scenario.on ?? AMOY, AMOY);
  const at = {
    Amoy: { chain: {}, rpc: "other", maxGas: 1, maxBatchGas: 2 },
    Sepolia: { chain: {}, rpc: "expected", maxGas: 0.001, maxBatchGas: 0.002 },
  };
  const funds = { expected: { nonce: 8 }, audit: {}, pending: async () => 8 };
  const { chainId, emailGuard, check } = await windowSettings(scenario, { site: { origin }, at, gas: false } as never,
    SEPOLIA.mana, 0, async (chain, site, account) => {
      assert.equal(chain, at.Sepolia.chain);
      assert.equal(site, origin);
      assert.equal(account, SEPOLIA.mana);
      return funds as never;
    });
  assert.equal(chainId, SEPOLIA.chain.id);
  assert.equal(check, funds);
  assert.ok(emailGuard?.dry);
  assert.equal(emailGuard.chain, at.Sepolia.chain);
  assert.equal(emailGuard.rpc, "expected");
  assert.equal(emailGuard.nonce, 8);
  assert.equal(emailGuard.budget, 10n ** 15n);
  const lists = await windowSettings(row("UC-26d"), { site: { origin }, at, gas: false, parcels: { shared: "7" } } as never, SEPOLIA.mana, 0, async () => funds as never);
  assert.equal(lists.emailGuard?.land, "7");
  for (const [phase, land, caseId, listing] of [["rent", "8", "UC-30c-rent", undefined], ["claim", "7", "UC-30c-claim", "the id"]] as const) {
    const { emailGuard: guard } = await windowSettings(paidPhase(row("UC-30c"), phase), { site: { origin }, at, gas: false, parcels: { shared: "7", rental: "8" }, claiming: listing } as never, SEPOLIA.mana, 0, async () => funds as never);
    assert.deepEqual([guard?.land, guard?.caseId, guard?.rental?.listing, guard?.audit?.caseId], [land, caseId, listing, caseId]);
  }
  assert.equal(lists.emailGuard?.rental, undefined);
  const context = {
    setDefaultNavigationTimeout() {}, routeWebSocket() {}, route() {},
    newPage: async () => ({ on() {} }),
  };
  const window = await openActor({ newContext: async () => context } as never, {
    name: "A", chainId, emailGuard, sites: origin, allowedTo: [], holds: true,
    mail: { address: "tests+buyer@example.com", watch: async () => { throw new Error("Unexpected login"); } },
    account: { address: SEPOLIA.mana, storage: { cookies: [], origins: [] } },
  });
  assert.equal(window.wallet.chainId(), SEPOLIA.chain.id);
  assert.ok(window.finishEmail);
  await window.finishEmail();
});

for (const id of ["UC-18n", "UC-20w"]) test(id + " refuses a stray relay post even when the window closes", async () => {
  const handlers: ((route: unknown) => Promise<void>)[] = [];
  const cut: string[] = [];
  const context = { routeWebSocket() {}, route(_: string, handle: typeof handlers[number]) { handlers.push(handle); } };
  await guardRelays({ cut, context, wallet: {} } as never, row(id), origin, false);
  assert.ok(handlers.length);
  for (const handle of handlers) {
    let aborted = false;
    await handle({
      request: () => ({ url: () => "https://other.example/transactions", method: () => "POST" }),
      abort: async () => { aborted = true; throw new Error("Page closed"); },
    });
    assert.ok(aborted);
  }
  assert.ok(cut.includes("Unexpected relay destination"));
});

const select = (args: string, omitted: { id: string; title: string; why: string }[] = []) => {
  const { names, picks, gas, plan } = modeOf(args.split(" "));
  return chosen(names, picks, gas || plan, plan, CASES, omitted);
};
for (const args of ["all", "--tier full", "--tier happy", "--flow sell", "--network sepolia", "--network amoy", "UC-43"]) {
  test("the paid batch and plan agree for " + args, () => {
    const omitted: { id: string; title: string; why: string }[] = [];
    const paid = select("--spend-gas " + args, omitted);
    if (args === "UC-43") assert.equal(paid.length, 0);
    else assert.ok(paid.length);
    assert.equal(emailBudget(paid, [args]), undefined);
    assert.equal(maskBatch(paid, false), false);
    onePurchase(paid.map(s => s.id));
    assert.ok(!paid.some(s => s.inWorld || s.polygonFirst));
    assert.deepEqual(select("--plan " + args).filter(s => s.sends || SCENARIOS.includes(s)).map(s => s.id), paid.map(s => s.id));
    if (args === "all") {
      for (const id of ["UC-25j", "UC-27e", "UC-43h", "UC-43b", "IW-02"])
        assert.ok(omitted.some(r => r.id === id && r.why), id);
    }
  });
}
test("even without gas a group, all or a filter never opens an email account", () => {
  for (const args of ["all", "UC-20", "--account email"]) assert.ok(!select(args).some(s => s.email));
  assert.deepEqual(select("--account email"), []);
  assert.deepEqual(select("UC-20w"), [row("UC-20w")]);
});
test("the command explains an empty email selection before any account setup", () => {
  const cmd = fileURLToPath(new URL("../scenario.mts", import.meta.url));
  const result = spawnSync(process.execPath, [cmd, "--account=email"], {
    env: { E2E_REMOTE_ORIGIN: origin }, encoding: "utf8", timeout: 15_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /UC-20w left out .*full ID/);
  assert.match(result.stderr, /No case remains/);
});

test("a local relay acceptance only enters a paid run or plan by its complete ID", () => {
  const local = CASES.map(s => s.id === "UC-18n" ? { ...s, sends: "alone" as const } : s);
  for (const plan of [false, true]) {
    for (const group of ["UC-18", "all"])
      assert.ok(!chosen([group], {}, true, plan, local).some(s => s.id === "UC-18n"));
    assert.deepEqual(chosen(["UC-18n"], {}, true, plan, local).map(s => s.id), ["UC-18n"]);
  }
});
test("a plan cannot price an explicitly forbidden batch", () => {
  assert.throws(() => select("--plan UC-43h UC-31c"), /not-payable/);
  assert.throws(() => select("--plan UC-43b UC-43c"), /Run/);
  assert.throws(() => select("--plan UC-25j UC-27e"), /Pick just one/);
  assert.throws(() => select("--plan IW-02 UC-43c"));
  assert.deepEqual(select("--plan UC-43d UC-43e").map(s => s.id), ["UC-43d", "UC-43e"]);
});
test("an explicit ID still reaches the isolation checks", () => {
  const names = ["UC-43h", "UC-31c"];
  assert.throws(() => emailBudget(select("--spend-gas " + names.join(" ")), names), /not-payable/);
  assert.throws(() => select("--spend-gas UC-43b UC-43c"), /Run/);
  assert.ok(maskBatch(select("--spend-gas UC-43d UC-43e"), false));
});
test("the notification case opts out of video and tracing before its windows open", () => {
  assert.equal(row("UC-05f").unfilmed, true);
});

test("a recovered relay write still stops the next paid collection even with a known fee", async () => {
  const calls: number[] = [];
  await assert.rejects(runCollections([1, 2], true, async n => {
    calls.push(n);
    return { late: "Reconcile the relay hash before another paid run.", spend: [{ payer: "the relay", gas: 0.01, transactions: 1 }] } as RunRecord;
  }), /reconcile/i);
  assert.deepEqual(calls, [1]);
});

test("a missing collection fee or unresolved submission stops the next paid collection", async () => {
  for (const unresolved of [false, true]) {
    const calls: number[] = [];
    await assert.rejects(runCollections([1, 2, 3], true, async n => {
      calls.push(n);
      const step = n === 2 && unresolved ? { tx: [], unresolved: ["the relay"] }
        : { tx: [{ hash: "0x01" as const, by: "the relay", fee: n === 1 ? 0 : null }] };
      return { spend: spendOf({ steps: [step] }, []) } as RunRecord;
    }), /unknown/i);
    assert.deepEqual(calls, [1, 2]);
  }
});
