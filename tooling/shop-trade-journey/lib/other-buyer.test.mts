import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tellsPlan } from "../scenario.mts";
import { SCENARIOS } from "./scenarios.mts";
import { CASES } from "./cases.mts";
import { planned } from "./forecast.mts";

it("lets the wallet that sells elsewhere be B only in UC-05f, where the creator sells", () => {
  const others = CASES.filter((s) => s.otherBuyer);
  assert.deepEqual(others.map((s) => [s.id, s.creator]), [["UC-05f", true]]);
});

it("plans the funds of the wallets that the case really uses", () => {
  const wallets = { A: "0xa", B: "0xb", "the treasury": "0xc", "the relay": null } as const;
  assert.deepEqual(planned([{ otherBuyer: true }], wallets), { ...wallets, A: "0xb", B: "0xa" });
  assert.deepEqual(planned([{}], wallets), wallets);
  assert.deepEqual(planned([{ otherBuyer: true }, {}], wallets), wallets);
});

it("lists a different buyer apart from skipped cases in the printed and saved batch plan", async t => {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = t.mock.method(console, "log", () => {});
  const other = CASES.find(s => s.otherBuyer)!;
  const blocked = CASES.find(s => !s.otherBuyer)!;
  const journey = SCENARIOS[0]!;
  await tellsPlan({ wallets: {} } as never, [journey, other, blocked], dir, { pending: async () => "waiting" } as never, []);
  const plan = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!, "plan.json"), "utf8"));
  assert.deepEqual(plan.notCounted, [journey.id, other.id]);
  assert.deepEqual(plan.skipped.map((s: { id: string }) => s.id), [blocked.id]);
  const text = log.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  const [before, skipped] = text.split("Selected, and it wouldn't run");
  assert.ok(before!.includes(other.id) && before!.includes("B is another wallet in this case"));
  assert.ok(skipped!.includes(blocked.id) && !skipped!.includes(other.id));
});
