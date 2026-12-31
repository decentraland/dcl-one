import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { custom, encodeFunctionData, erc721Abi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { SEPOLIA_LAND, SEPOLIA_MASKS } from "./contracts.mts";
import { allowedTo, isUnique, SEPOLIA } from "./places.mts";
import { testnetWallet } from "./wallet.mts";

const ITEM = `0x${"cc".repeat(20)}`;

describe("a mask on Sepolia", () => {
  /** What becomes of a permission for `contract`, asked of the wallet of a run. */
  async function asks(contract: string, gas: boolean) {
    const key = generatePrivateKey();
    const rpc: string[] = [];
    const transport = () => custom({ request: async ({ method }: { method: string }) => void rpc.push(method) });
    const wallet = testnetWallet({ key, chainId: sepolia.id, allowedTo: allowedTo(ITEM, gas), holds: !gas, transport: transport as never });
    const data = encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [SEPOLIA.marketplace, true] });
    const said = await wallet.request({ method: "eth_sendTransaction", params: [{ from: privateKeyToAccount(key).address, to: contract, data }] }).then(() => "sent", (e: Error) => e.message);
    return { said, wanted: wallet.wanted.map((w) => w.asked.what), sent: [wallet.sent.length, wallet.lost, rpc.length] };
  }
  it("reaches the wallet of a run that sends nothing, which holds it back", async () => {
    const { said, wanted, sent } = await asks(SEPOLIA_MASKS, false);
    assert.equal(said, "User rejected the request.");
    assert.match(wanted.join(), /its masks/);
    assert.deepEqual(sent, [0, 0, 0]);
  });
  it("is refused by the wallet of one that sends", async () => {
    const { said, sent } = await asks(SEPOLIA_MASKS, true);
    assert.match(said, /^refused: /);
    assert.deepEqual(sent, [0, 0, 0]);
  });
  it("is one of a kind, as a LAND is, and an item's copy isn't", () => assert.deepEqual([SEPOLIA_MASKS, SEPOLIA_LAND, ITEM].map(isUnique), [true, true, false]));
});
