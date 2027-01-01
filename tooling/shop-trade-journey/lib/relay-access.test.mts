import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { generatePrivateKey } from "viem/accounts";
import { CASES, localPaidCases } from "./cases.mts";
import { armSimulation, simulatesRelay } from "./relay-access.mts";
import { localOrigin, localWallet } from "./relay-fixture.mts";
import { onPaper, type Person } from "./scenarios.mts";
import { testnetWallet } from "./wallet.mts";
import { scripts } from "./polygon-relay.mts";

test("every case that can arm a simulated relay is checked before setup", () => {
  const ids = "01d 01e 01j 02e 11f 11k 11m 11o 11p 11q 11r 13h 14b 15b 15e 15f 15g 15h 15i 15j 16j 16k 16l 17b 17d 17e 17f 17g 18f 18g 18h 18i 18j 18l 18m 20d 20g 20h 20i 20j 20k 20l 20m 20n 20o 20p 20q 20r 20s 20v 20y 21i 21j 22e 23d".split(" ");
  assert.deepEqual(CASES.filter(s => simulatesRelay(s, false)).map(s => s.id.slice(3)).sort(), ids);
  for (const [id, answers] of Object.entries(scripts)) if (answers.length && id !== "18n") assert.ok(ids.includes(id), id);
  for (const gas of [true, false]) for (const s of CASES) {
    if (/fakeRelay\(/.test(String(s.steps)) || onPaper(s, gas).some(step => /fakeRelay\(/.test(String(step.run)) &&
      (!String(step.run).includes("relayIsDown") || step.name.includes("refuses"))))
      assert.ok(simulatesRelay(s, gas), s.id);
  }
  const lib = new URL(".", import.meta.url);
  const uses = readdirSync(lib).filter(f => f.endsWith(".mts") && !f.endsWith(".test.mts")).flatMap(file =>
    Array.from(readFileSync(new URL(file, lib), "utf8").matchAll(/\b(?:fakeRelay|isolateRelay)\(|\.standIn\s*=(?!=)/g), () => file));
  assert.deepEqual(uses.sort(), ["cases-creator", "cases-credits", "cases-new", "cases-new", "cases-new", "cases-polygon",
    "cases-polygon", ...Array(6).fill("cases-trade"), "polygon-fee", "polygon-relay", "polygon-retry", "relay-access", "stage"].map(f => f + ".mts"));
});

test("every paid local case requires disposable wallets even with both Anvil nodes available", async () => {
  const wallet = testnetWallet({ key: generatePrivateKey(), holds: true });
  const denied = localWallet(wallet, wallet.address);
  const allowed = localWallet(wallet);
  const cases = await localPaidCases(allowed.nodes, true, localOrigin, localOrigin);
  const paid = cases.filter(s => s.localOnly && s.sends);
  for (const id of ["UC-08g", "UC-08h", "UC-16c", "UC-43a", "UC-44a"]) assert.ok(paid.some(s => s.id === id));
  for (const s of paid) {
    assert.match((await denied.access.pending(s, true)) ?? "", /disposable/, s.id);
    assert.equal(await allowed.access.pending(s, true), null, s.id);
  }
  const cart = paid.find(s => s.id === "UC-08h")!;
  assert.equal(await denied.access.pending(cart, false), null);
  allowed.nodes.Sepolia.rpc = "https://node.example";
  assert.match((await allowed.access.pending(cart, true))!, /Anvil/);
});

test("both forks and the actual signing account are checked at selection and again when armed", async () => {
  const wallet = testnetWallet({ key: generatePrivateKey(), holds: true });
  const actor = { wallet, address: wallet.address, page: { url: () => localOrigin } } as unknown as Person;
  const row = (id: string) => CASES.find(s => s.id === "UC-" + id)!;
  const denied = localWallet(wallet, wallet.address).access;
  for (const id of ["20k", "22e", "01d"]) {
    assert.match((await denied.pending(row(id), false))!, /disposable/);
    await assert.rejects(armSimulation(actor));
  }
  const remote = localWallet(wallet, "other", "https://shop.example").access;
  for (const gas of [true, false]) for (const id of "01d 01e 01j 02e 11f 14b 15b 17b 20d 20g".split(" "))
    assert.match((await remote.pending(row(id), gas))!, id === "01j" ? /email sign-in/ : /disposable/);
  assert.match((await remote.pending(row("22e"), false))!, /disposable/);
  assert.equal(await remote.pending(row("22e"), true), null);
  for (const name of ["Amoy", "Sepolia"] as const) {
    const { access, nodes } = localWallet(wallet);
    assert.equal(await access.pending(row("20k"), false), null);
    nodes[name].rpc = "https://node.example";
    assert.match((await access.pending(row("20k"), false))!, /disposable/);
    await assert.rejects(armSimulation(actor));
  }
  assert.equal(wallet.standIn, undefined);
  const { access } = localWallet(wallet);
  assert.equal(await access.pending(row("22e"), false), null);
  assert.equal(await armSimulation(actor), wallet.standIn);
});
