import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Asked } from "./asked.mts";
import { expecting, type Stops } from "./evidence.mts";
import { either, inAnyOrder, payment } from "./stops.mts";

const asked = (what: string): Asked => ({ what });
const only = (what: string): Stops => (a) => {
  if (a.what !== what) throw new Error(`not ${what}`);
  return what;
};

describe("either", () => {
  it("takes the first that fits, and says why none does", () => {
    assert.equal(either(only("to buy"), only("to sell"))(asked("to sell")), "to sell");
    assert.throws(() => either(only("to buy"), only("to sell"))(asked("to sign")), /not to buy; or not to sell/);
  });
});

describe("inAnyOrder", () => {
  it("takes each once, whichever comes first", () => {
    const [first, second] = inAnyOrder(only("to buy"), only("to sell"));
    assert.deepEqual([first!(asked("to sell")), second!(asked("to buy"))], ["to sell", "to buy"]);
  });
  it("takes none twice", () => {
    const [first, second] = inAnyOrder(only("to buy"), only("to sell"));
    first!(asked("to sell"));
    assert.throws(() => second!(asked("to sell")), /not to buy/);
  });
});

describe("payment", () => {
  const pays = (gas: boolean) => only(gas ? "to pay the gas" : "to sign");
  it("is one signature, and then the wallet's own transaction only if it comes", () => {
    const relayed = expecting([...payment(pays), only("to list")]);
    relayed.allows(asked("to sign"));
    assert.equal(relayed.left(), 1);
    relayed.allows(asked("to list"));
    assert.equal(relayed.left(), 0);
    const paid = expecting(payment(pays));
    paid.allows(asked("to sign"));
    assert.equal(paid.left(), 0);
    paid.allows(asked("to pay the gas"));
    assert.throws(() => paid.allows(asked("to pay the gas")), /does not expect after the 2 before/);
  });
  it("is never the transaction first", () => assert.throws(() => expecting(payment(pays)).allows(asked("to pay the gas")), /not to sign/));
});
