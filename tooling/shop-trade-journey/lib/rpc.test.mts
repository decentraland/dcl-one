import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readsAfter, type Asked } from "./rpc.mts";

const read = (at: number, answer: bigint, to = "0xa"): Asked => ({ at, to, data: "0x", answer });
const say = (asked: Asked[], done: number) => readsAfter(asked, done, (r) => r.to === "0xa", (n) => `${n}`);

describe("readsAfter", () => {
  it("tells each wanted read after the receipt, the last one by then", () =>
    assert.deepEqual(say([read(0, 3n), { at: 10, receipt: 7n }, read(160, 3n), { at: 100, receipt: 9n }, read(170, 5n, "0xb"), { at: 500, receipt: 11n }], 200), ["The page read it 60 ms after asking for the receipt, of block 9, and was told 3"]));
  it("says when there was none", () => assert.deepEqual(say([read(0, 3n), { at: 10, receipt: 7n }], 20), ["No direct read of it was seen after the receipt, of block 7"]));
  it("is nothing without a receipt", () => assert.deepEqual(say([read(0, 3n)], 20), []));
});
