import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codeTurn } from "./login-codes.mts";

const TO = "tests+a@example.com", WINDOW = 310_000;
async function inFolder(work: (ask: (address?: string) => ReturnType<typeof codeTurn>, at: { now: number }, dir: string, said: string[]) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "codes-")), at = { now: 1_000_000 }, said: string[] = [];
  const time = { now: () => at.now, pause: async (ms: number) => void (at.now += ms), say: (text: string) => void said.push(text) };
  try { await work((address = TO) => codeTurn(address, { dir, time }), at, dir, said); }
  finally { rmSync(dir, { recursive: true }); }
}

test("a fourth code waits until the first is out of the count, whatever the tag", () => inFolder(async (ask, at, dir, said) => {
  for (const address of [TO, "TESTS+b@example.com", "tests@example.com"]) { await ask(address); at.now += 1_000; }
  assert.deepEqual([at.now, said], [1_003_000, []]);
  await ask("other@example.com");
  assert.equal(at.now, 1_003_000);
  await ask();
  assert.equal(at.now, 1_000_000 + WINDOW);
  await ask();
  assert.equal(at.now, 1_001_000 + WINDOW);
  assert.equal(said.length, 2);
  for (const file of readdirSync(dir)) assert.ok(!/example|tests/.test(file + readFileSync(join(dir, file), "utf8") + said));
}));

test("after a refusal the next one waits for the oldest that is known", () => inFolder(async (ask, at) => {
  await ask();
  at.now += 60_000;
  (await ask()).refused();
  at.now += 20_000;
  await ask();
  assert.equal(at.now, 1_000_000 + WINDOW);
  await ask();
  assert.equal(at.now, 1_000_000 + WINDOW);
}));

test("a refusal still waits, and ends, when the count was removed meanwhile", () => inFolder(async (ask, at, dir) => {
  const turn = await ask();
  rmSync(join(dir, readdirSync(dir)[0]!));
  turn.refused();
  await ask();
  assert.equal(at.now, 1_000_000 + WINDOW);
}));

test("a count that can't be read stops the login", () => inFolder(async (ask, _, dir) => {
  await ask();
  writeFileSync(join(dir, readdirSync(dir)[0]!), "{");
  await assert.rejects(ask(), /can't be read/);
}));
