import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright-core";
import { givesCode } from "./email.mts";

/** A login page that shows an alert instead of asking for the code. */
const refusing = (() => {
  const field = { waitFor: async () => {}, fill: async () => {}, click: async () => {}, isVisible: async () => false, innerText: async () => "no",
    first: () => field, or: () => field };
  return { getByTestId: () => field, locator: () => field } as unknown as Page;
})();
async function login(status: number | undefined, watch = async () => ({ close() {}, code: async () => ({ code: "1" }) })) {
  const did: string[] = [];
  await assert.rejects(givesCode(refusing, { address: `${Math.random()}@example.com`, watch: watch as never, loginStatus: () => status,
    turn: async () => ({ refused: async () => void did.push("refused"), unused: async () => void did.push("unused") }) }, { shot: async () => {} }));
  return did;
}

test("only a refusal for too many codes makes the next login wait, or one that nobody could read", async () => {
  assert.deepEqual(await login(429), ["refused"]);
  assert.deepEqual(await login(undefined), ["refused"]);
  for (const status of [502, 0]) assert.deepEqual(await login(status), []);
});

test("a login that stops before it asks for a code gives its turn back", async () => {
  assert.deepEqual(await login(undefined, async () => { throw new Error("no inbox"); }), ["unused"]);
});
