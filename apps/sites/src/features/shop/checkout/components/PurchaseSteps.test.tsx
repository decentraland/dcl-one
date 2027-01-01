// @vitest-environment jsdom
import "../../test-setup";
// The purchase's two steps, over a grant the test answers: what the press starts, what each failure says, and what follows
// once the wallet answers. The real purchases run them in CartPage.test, BuyModal.test and CombinedBuy.test.

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthorizationKind, GrantCancelledError, GrantInProgressElsewhereError, GrantReviewError, type ShopAuthorization } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { requireContracts } from "@dcl/one-ui/apps/shop/checkout/chain/contracts";
import { GaslessUnavailableError } from "@dcl/one-ui/apps/shop/checkout/chain/metatx";
import { TxPendingError } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import type { CartGroup } from "@shop/cart/partition";
import { AttemptOpenError, type Exit } from "@shop/checkout/chain/attempts";
import { refusedBeforeWallet, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { CHAIN } from "@shop/model/chain";
import type { ManaWei } from "@shop/model/money";
import type { PendingApproval } from "../useCheckout";
import { authorizationOf, PurchaseStepsBody, usePurchaseSteps, type AuthorizationAsked } from "./PurchaseSteps";

const book = requireContracts(CHAIN.POLYGON);
const MANA = 10n ** 18n;
const auth: ShopAuthorization = { kind: AuthorizationKind.Allowance, contractAddress: book.mana.address, spenderAddress: book.collectionStore!.address, chainId: CHAIN.POLYGON };
const asking = (over: Partial<AuthorizationAsked> = {}): AuthorizationAsked => ({
  id: auth,
  payment: "one",
  auth,
  exact: false,
  amount: (12n * MANA) as ManaWei,
  name: "Rainbow Hat",
  price: "12 MANA",
  grant: async () => {},
  onAuthorized: () => {},
  onCancel: () => {},
  ...over,
});

/** A grant the test answers: the wallet's prompt, held open. */
function heldGrant() {
  let settle: { resolve(): void; reject(e: unknown): void };
  const grant = vi.fn(() => new Promise<void>((resolve, reject) => (settle = { resolve, reject })));
  return { grant, answer: () => act(async () => settle.resolve()), refuse: (e: unknown) => act(async () => settle.reject(e)) };
}

/** `paying`: the payment is under way, as it is from the press of Buy. */
function Dialog({ asked, paying = true, sent = false, managed = false }: { asked: AuthorizationAsked | null; paying?: boolean; sent?: boolean; managed?: boolean }) {
  const steps = usePurchaseSteps(asked, () => paying, managed);
  return steps ? <PurchaseStepsBody steps={steps} sent={sent} managed={managed} /> : <p>NO STEPS</p>;
}

const press = () => act(async () => fireEvent.click(screen.getByTestId("authorize-step-action")));
const step = () => screen.getAllByRole("listitem").find((row) => row.getAttribute("aria-current") === "step")?.textContent;

describe("a purchase that has to authorize its MANA", () => {
  it("asks for nothing until Authorize is pressed, then once, and says what comes next", async () => {
    const { grant } = heldGrant();
    render(<Dialog asked={asking({ grant })} />);
    expect(step()).toBe("1Authorize");
    expect(screen.getByRole("group", { name: "Authorize MANA" })).toHaveTextContent("First, authorize the Decentraland Collection Store on Polygon to use your MANA when you buy. No MANA is charged now.");
    expect(screen.getByRole("link", { name: "Decentraland Collection Store (opens in a new tab)" })).toHaveAttribute("href", `https://polygonscan.com/address/${auth.spenderAddress}`);
    expect(grant).not.toHaveBeenCalled();
    await press();
    await press();
    expect(grant).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Authorize it in your wallet, then wait for Polygon to confirm it. The purchase comes next.")).toBeTruthy();
  });

  it("goes on to Buy by itself, on the callback it has once the wallet answers, and stays there until the payment ends", async () => {
    const { grant, answer } = heldGrant();
    const before = vi.fn();
    const after = vi.fn();
    const view = render(<Dialog asked={asking({ grant, onAuthorized: before })} />);
    await press();
    view.rerender(<Dialog asked={asking({ grant, onAuthorized: after })} />);
    await answer();
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
    view.rerender(<Dialog asked={null} />);
    expect(step()).toBe("2Buy");
    expect(screen.getByRole("group", { name: "Buy Rainbow Hat" })).toHaveTextContent("MANA authorized. Now confirm the purchase in your wallet: Rainbow Hat for 12 MANA.");
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    view.rerender(<Dialog asked={null} sent />);
    expect(screen.getByRole("group", { name: "Buy Rainbow Hat" })).toHaveTextContent("Your purchase was sent: Rainbow Hat for 12 MANA.");
    expect(screen.getByText("Waiting for the transaction to confirm…")).toBeTruthy();
    view.rerender(<Dialog asked={null} paying={false} />);
    expect(screen.getByText("NO STEPS")).toBeTruthy();
    // Over for good: another payment under way isn't this one's.
    view.rerender(<Dialog asked={null} />);
    expect(screen.getByText("NO STEPS")).toBeTruthy();
  });

  it("does nothing more when the wallet answers a step that is gone, or that asks for another contract by then", async () => {
    const authorized = vi.fn();
    const first = heldGrant();
    const view = render(<Dialog asked={asking({ grant: first.grant, onAuthorized: authorized })} />);
    await press();
    view.rerender(<Dialog asked={asking({ id: {}, grant: first.grant, onAuthorized: authorized })} />);
    // The next request starts with nothing pressed.
    expect(screen.getByTestId("authorize-step-action")).not.toHaveAttribute("aria-disabled", "true");
    await first.answer();
    expect(authorized).not.toHaveBeenCalled();
    const second = heldGrant();
    view.rerender(<Dialog asked={asking({ id: second, grant: second.grant, onAuthorized: authorized })} />);
    await press();
    view.unmount();
    await second.answer();
    expect(authorized).not.toHaveBeenCalled();
  });

  it.each([
    ["the wallet's own no", Object.assign(new Error("User rejected the request."), { code: 4001 }), "You declined the authorization in your wallet."],
    ["one still confirming", new TxPendingError("0x1"), "Your MANA authorization is still confirming on Polygon. Press Authorize again in a moment to check it."],
    ["one under way in another window", new GrantInProgressElsewhereError(), "A MANA approval is already in progress in another window. Try again in a moment."],
    ["one confirmed on what has changed since", new GrantReviewError("This changed since you opened it, so nothing was sent. Review it and try again."), "This changed since you opened it, so nothing was sent. Review it and try again."],
    ["one the page ended", new GrantCancelledError("Another purchase holds it."), "Another purchase holds it."],
    ["one the page's own guard stopped", refusedBeforeWallet(new Error("Not from here.")), "Not from here."],
    ["a wallet on another network", new WrongNetworkError(CHAIN.ETHEREUM, CHAIN.POLYGON), "Your wallet is on Ethereum, but this runs on Polygon. Switch networks in your wallet and try again."],
    ["one whose answer from the relay was lost", new GaslessUnavailableError("Failed to fetch", "relayer-unreachable"), "We couldn't confirm whether the transaction went through. It may still complete, so check before trying again."],
    ["one that the relay says it didn't send", new GaslessUnavailableError("execution reverted", "relayer-rejected", { error: "invalid_transaction" }), "The authorization didn't go through. Try again."],
    ["anything else", new Error("0xdeadbeef execution reverted at 12"), "The authorization didn't go through. Try again."],
  ])("says what happened and takes another press: %s", async (_case, failure, said) => {
    const { grant, refuse } = heldGrant();
    const authorized = vi.fn();
    render(<Dialog asked={asking({ grant, onAuthorized: authorized })} />);
    await press();
    await refuse(failure);
    expect(screen.getByRole("alert")).toHaveTextContent(said);
    // One still confirming may go through yet: it is no failure.
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", failure instanceof TxPendingError || failure instanceof GrantInProgressElsewhereError || said.startsWith("We couldn't confirm") ? "warning" : "error");
    expect(authorized).not.toHaveBeenCalled();
    await press();
    expect(grant).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("doesn't send an email account to a wallet it doesn't have", async () => {
    const { grant, answer } = heldGrant();
    const view = render(<Dialog asked={asking({ grant })} managed />);
    await press();
    expect(screen.getByText("Authorizing your MANA. The purchase comes next.")).toBeTruthy();
    await answer();
    view.rerender(<Dialog asked={null} managed />);
    expect(screen.getByRole("group", { name: "Buy Rainbow Hat" })).toHaveTextContent("MANA authorized. Buying Rainbow Hat for 12 MANA.");
    expect(screen.getByText("Preparing your purchase…")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/wallet/);
  });

  it("doesn't tell an email account that it declined in a wallet", async () => {
    const { grant, refuse } = heldGrant();
    render(<Dialog asked={asking({ grant })} managed />);
    await press();
    await refuse(new DOMException("The request was cancelled.", "AbortError"));
    expect(screen.getByRole("alert")).toHaveTextContent("The authorization didn't go through. Try again.");
    expect(document.body.textContent).not.toMatch(/wallet/);
  });
});

describe("an earlier authorization that may still go through", () => {
  const exit = (over: Partial<Exit> = {}): Exit => ({ call: "0x1", open: ["a"], revision: "1", other: false, pays: false, ...over });
  const stopped = (over: Partial<Exit> = {}) => new AttemptOpenError(["wallet"], undefined, exit(over));
  const AGAIN = "It may still go through and allow all your MANA again, even if you turn that off later. Wait a few minutes before you try again. If it's pending in your wallet, cancel it there first.";
  const REPLACES = "It may still go through and replace the amount you allow now, even after you buy. Wait a few minutes before you try again. If it's pending in your wallet, cancel it there first.";
  const TWICE = "If your last try also goes through, you may pay the network fee twice.";
  const again = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
  /** A press lands once the warning has been up a moment. */
  const later = () => vi.setSystemTime(Date.now() + 600);
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => void vi.useRealTimers());

  it.each([
    ["any amount, twice", false, {}, `We couldn't confirm your last try. ${AGAIN}`],
    ["the same amount", true, {}, `We couldn't confirm an earlier try to allow this MANA. ${REPLACES}`],
    ["another amount", true, { other: true }, `We couldn't confirm an earlier try to allow a different amount of MANA. ${REPLACES}`],
    ["any after an amount, paid for", false, { other: true, pays: true }, `We couldn't confirm an earlier try to allow a different amount of MANA. ${REPLACES} ${TWICE}`],
  ])("warns before it goes once more, with what it allows on screen: %s", async (_case, exact, over, said) => {
    const grant = vi.fn(async (_exit?: Exit) => {}).mockRejectedValueOnce(stopped(over));
    const authorized = vi.fn();
    render(<Dialog asked={asking({ grant, exact, onAuthorized: authorized })} />);
    await press();
    expect(screen.getByRole("alert").textContent).toBe(said);
    expect(screen.getByRole("link", { name: "Decentraland Collection Store (opens in a new tab)" })).toBeTruthy();
    expect(document.body.textContent).toContain(exact ? "Up to 12 MANA" : "This purchase takes 12 MANA. It stays authorized for later purchases too");
    // The second click of the press that brought it.
    await again();
    expect(grant).toHaveBeenCalledTimes(1);
    later();
    await again();
    expect(grant.mock.calls).toEqual([[undefined], [exit(over)]]);
    expect(authorized).toHaveBeenCalledTimes(1);
  });

  it("chooses it once: stopped again, it is warned of again", async () => {
    const grant = vi.fn(async (_exit?: Exit) => {}).mockRejectedValueOnce(stopped()).mockRejectedValueOnce(stopped({ revision: "2" }));
    render(<Dialog asked={asking({ grant })} />);
    await press();
    later();
    await again();
    later();
    await again();
    expect(grant.mock.calls.map(([chosen]) => chosen?.revision)).toEqual([undefined, "1", "2"]);
  });

  it("is chosen for one request: the next one, for the same contract, starts with nothing chosen", async () => {
    const grant = vi.fn(async (_exit?: Exit) => {}).mockRejectedValueOnce(stopped());
    const view = render(<Dialog asked={asking({ grant })} />);
    await press();
    later();
    view.rerender(<Dialog asked={asking({ id: {}, grant })} />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await press();
    expect(grant.mock.calls).toEqual([[undefined], [undefined]]);
  });

  it("closes without sending anything", async () => {
    const grant = vi.fn(async (_exit?: Exit) => {}).mockRejectedValueOnce(stopped());
    const left = vi.fn();
    render(<Dialog asked={asking({ grant, onCancel: left })} />);
    await press();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(left).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["one only the relay may still run", false, new AttemptOpenError(["relay"], undefined, exit())],
    ["one with no retry to choose", false, new AttemptOpenError(["wallet"])],
    ["an email account's", true, stopped()],
  ])("offers no choice for %s", async (_case, managed, failure) => {
    render(<Dialog asked={asking({ grant: vi.fn().mockRejectedValue(failure) })} managed={managed} />);
    await press();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("An earlier request for this may still go through, so nothing new was sent.");
    if (managed) expect(document.body.textContent).not.toMatch(/wallet/);
  });
});

describe("what a checkout asks to be authorized", () => {
  const group = (over: Partial<CartGroup> = {}) => ({ keyId: "g", lineIds: ["hat"], units: 1, total: { method: "mana", amount: (12n * MANA) as ManaWei }, ...over }) as CartGroup;
  const approval = (request: Partial<PendingApproval["request"]> = {}): PendingApproval => ({ request: { auth, index: 1, total: 1, requiredWei: 5n * MANA, keyId: "g", ...request }, grant: async () => {}, resolve: vi.fn() });
  const names = (id: string) => ({ hat: "Rainbow Hat" })[id];

  it("is the payment's whole price, for its one item by name or for all of them", () => {
    expect(authorizationOf(approval(), [group()], names)).toMatchObject({ payment: "g", name: "Rainbow Hat", amount: 12n * MANA, exact: false });
    expect(authorizationOf(approval(), [group({ keyId: "other" }), group({ lineIds: ["hat", "bag"], units: 3 })], names)).toMatchObject({ name: "3 items" });
    expect(authorizationOf(approval(), [group({ units: 2 })], names)).toMatchObject({ name: "2 items" });
    // A cart that changed under it keeps what the contract itself has to take.
    expect(authorizationOf(approval(), [], names)).toMatchObject({ name: "your items", amount: 5n * MANA });
  });

  it("is exactly what the contract takes where the wallet allows no more", () => {
    render(<Dialog asked={authorizationOf(approval({ direct: { usdPegged: false } }), [group()], names)} />);
    expect(screen.getByText("Only what this purchase needs").parentElement!.parentElement).toHaveTextContent("Up to 5 MANA");
  });

  it("says what it covers in a box, and as text once a failed request has a message of its own", async () => {
    const grant = async () => Promise.reject(new Error("no answer"));
    render(<Dialog asked={authorizationOf({ ...approval(), grant }, [group()], names)} />);
    const step = screen.getByRole("group", { name: "Authorize MANA" });
    expect(within(step).getByRole("status")).toHaveTextContent("Only the first time for this contractThis purchase takes 12 MANA.");
    await act(async () => fireEvent.click(screen.getByTestId("authorize-step-action")));
    expect(await screen.findByTestId("authorize-step-error")).toBeTruthy();
    expect(within(step).queryByRole("status")).toBeNull();
    expect(step).toHaveTextContent("Only the first time for this contract. This purchase takes 12 MANA.");
  });

  it("says which contract it is, of the ones the payment needs", () => {
    const view = render(<Dialog asked={authorizationOf(approval({ total: 2 }), [group()], names)} />);
    expect(screen.getByRole("group", { name: "Authorize MANA (1 of 2)" })).toHaveTextContent("Decentraland Collection Store");
    view.rerender(<Dialog asked={authorizationOf(approval({ index: 2, total: 2, auth: { ...auth, spenderAddress: "0x0000000000000000000000000000000000000b22" } }), [group()], names)} />);
    // A contract the Shop doesn't name: its whole address.
    expect(screen.getByRole("group", { name: "Authorize MANA (2 of 2)" })).toHaveTextContent("0x0000000000000000000000000000000000000b22");
  });

  it("answers the checkout, authorized or left", () => {
    const pending = approval();
    const asked = authorizationOf(pending, [group()], names);
    asked.onAuthorized();
    expect(pending.resolve).toHaveBeenLastCalledWith(true);
    asked.onCancel();
    expect(pending.resolve).toHaveBeenLastCalledWith(false);
  });
});
