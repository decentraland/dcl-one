import { formatEther, parseEther } from "viem";
import type { StepTools } from "./evidence.mts";
import { SEPOLIA } from "./places.mts";
import { PAGE_MS, type Context, type Step } from "./scenarios.mts";
import { finishWith, ready } from "./shop.mts";

export function purchaseBudget(id: string, budget?: bigint): Pick<Context, "purchaseGas"> {
  return budget !== undefined && (id === "UC-25j" || id === "UC-27e") ? { purchaseGas: budget } : {};
}

/** The Shop rounds the displayed maximum up. Reserve every earlier send at its full gas limit and fee cap. */
export async function checkNewFee(c: Context, shown: string, expected: number, confirmed: boolean) {
  if (confirmed) throw new Error("The Shop asked to confirm a second fee increase");
  const parts = shown.replace(/\s+/g, " ").trim().split(/\bup to /i);
  const amount = /^(\d+(?:\.\d{1,18})?)(?: ETH)? · you have [\d,.]+$/i.exec(parts[1] ?? "")?.[1];
  if (parts.length !== 2 || !amount || parseEther(amount) <= 0n) throw new Error("Cannot read the new maximum network fee");
  const maximum = parseEther(amount);
  if (c.purchaseGas === undefined) throw new Error("The case has no gas budget");
  let left = c.purchaseGas;
  const { wallet } = c.a;
  const sent = [...wallet.sent];
  try {
    if (wallet.lost || sent.length !== expected || wallet.submissions !== expected || new Set(sent).size !== expected) throw new Error();
    for (const hash of sent) {
      const [tx, receipt] = await Promise.all([c.chain.getTransaction({ hash }), c.chain.getTransactionReceipt({ hash })]);
      if (tx.hash !== hash || receipt.transactionHash !== hash || !tx.blockHash || tx.blockHash !== receipt.blockHash ||
          tx.chainId !== SEPOLIA.chain.id || tx.from.toLowerCase() !== c.a.address.toLowerCase() ||
          receipt.from.toLowerCase() !== c.a.address.toLowerCase() || receipt.status !== "success" ||
          !(tx.gas > 0n) || !tx.maxFeePerGas || tx.maxFeePerGas <= 0n) throw new Error();
      left -= tx.gas * tx.maxFeePerGas;
    }
  } catch {
    throw new Error("Cannot verify every earlier transaction and receipt for A. The fee was not confirmed.");
  }
  if (maximum > left) throw new Error(`The new maximum of ${formatEther(maximum)} ETH exceeds the remaining gas budget of ${formatEther(left)} ETH`);
  return maximum;
}

/** `before`: what it had sent when Buy was pressed. `permissions`: how many it may send ahead of the purchase. */
export async function finishEmailPurchase(c: Context, s: StepTools, before: number, permissions = 0) {
  const { page, wallet } = c.a;
  const send = page.getByTestId("ethereum-send");
  const complete = page.locator('[data-testid="ethereum-send"][data-state="complete"]');
  const moved = page.locator('[data-testid="ethereum-send"][data-state="fee-moved"]');
  const failed = page.locator('[data-testid="ethereum-send"]:is([data-state="failed"],[data-state="unconfirmed"]), [role="dialog"] [role="alert"][data-blocked]');
  const confirm = ready(moved, /^Confirm the new fee$/i);
  let confirmed = false;
  for (;;) {
    await finishWith(page, s, { what: "the email purchase", done: complete.or(confirmed ? confirm : moved), failed });
    if (await complete.isVisible()) return;
    await s.shot("The network fee went up");
    const now = send.locator("dt").filter({ hasText: /^Network fee now$/ }).locator("..").locator("dd");
    const shown = await now.innerText({ timeout: PAGE_MS });
    const expected = wallet.sent.length;
    if (expected < before || expected > before + permissions) throw new Error("The new fee came after an unexpected number of transactions");
    const maximum = await checkNewFee(c, shown, expected, confirmed);
    if (!await confirm.isEnabled() || wallet.sent.length !== expected || wallet.submissions !== expected || wallet.lost ||
        await now.innerText({ timeout: PAGE_MS }) !== shown) throw new Error("The new fee or the purchase changed before confirmation");
    await confirm.click({ timeout: PAGE_MS });
    confirmed = true;
    s.note(`A confirmed the network fee again, up to ${formatEther(maximum)} ETH`);
  }
}

/** The Shop promises My items only once the chain names the account as owner. Its page says so from then on: closing the
 * dialog or reloading before that can still show the seller. A node that is behind is asked again every 30 s at most. */
const OWNER_SHOWN_MS = 90_000;
export const dialogNamesOwner = (c: Context): Step => ({
  name: "The finished dialog offers My items once the chain names A as the owner", part: "then", actor: "A", onFailure: "goes on",
  async run(s) {
    const send = c.a.page.getByTestId("ethereum-send");
    await c.a.page.getByRole("dialog").filter({ has: send }).getByRole("button", { name: /^My items$/i }).waitFor({ timeout: OWNER_SHOWN_MS });
    await s.shot("the finished purchase, with My items");
  },
});
