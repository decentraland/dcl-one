// @vitest-environment jsdom
import "../../test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CARD_READ_BOUND_MS } from "@shop/credits/credits";
import { reviewAttempt } from "@shop/model/review";
import { createDemo, DemoShell } from "../demo";
import { NoFundsBody } from "./CheckoutDialog";

afterEach(cleanup);

function renderBody(demo: ReturnType<typeof createDemo>, shortfall: number) {
  const review = reviewAttempt();
  render(
    <DemoShell demo={demo}>
      <NoFundsBody
        testId="nofunds"
        shortfall={shortfall}
        units={1}
        items={null}
        review={() => review}
        onLeave={() => null}
        onFailed={() => {}}
        onCancel={() => {}}
        onCheckout={() => {}}
      />
    </DemoShell>,
  );
}

/** The no-funds body over a balance read that answers only when `land` is called, with that card switch. */
function renderPending() {
  let land!: (card: "open" | "paused") => void;
  const card = new Promise<"open" | "paused">((resolve) => (land = resolve));
  const demo = createDemo({
    session: "web3",
    handlers: {
      userCredits: async () => ({
        credits: [],
        totalCredits: 0,
        totals: { expiring: 0, nonExpiring: 0 },
        usd: { balanceCents: 30, credits: 3 },
        cardPurchases: await card,
      }),
    },
  });
  renderBody(demo, 57);
  return { demo, land };
}

describe("the no-funds body while the card switch is still being read", () => {
  it("disables Buy while the switch is pending, so a press creates no order, and takes the packs away once it reads paused", async () => {
    const { demo, land } = renderPending();
    await waitFor(() => expect(screen.getAllByRole("radio").length).toBeGreaterThan(0));
    const buy = screen.getByTestId("nofunds-topup");
    expect(buy).toBeDisabled();
    fireEvent.click(buy);
    await act(async () => land("paused"));
    await waitFor(() => expect(screen.queryByTestId("nofunds-topup")).toBeNull());
    expect(screen.getByTestId("nofunds-card-closed")).toHaveAttribute("data-card", "paused");
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(demo.shop.log.some((r) => r.name === "createPackOrder")).toBe(false);
  });

  it("lets a pack be bought once the switch reads open", async () => {
    const { land } = renderPending();
    await waitFor(() => expect(screen.getByTestId("nofunds-topup")).toBeDisabled());
    await act(async () => land("open"));
    await waitFor(() => expect(screen.getByTestId("nofunds-topup")).toBeEnabled());
  });

  it("lets Buy through once a read that has not answered passes the bound, and takes it away if it answers paused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { land } = renderPending();
      await waitFor(() => expect(screen.getByTestId("nofunds-topup")).toBeDisabled());
      await act(() => vi.advanceTimersByTimeAsync(CARD_READ_BOUND_MS));
      await waitFor(() => expect(screen.getByTestId("nofunds-topup")).toBeEnabled());
      await act(async () => land("paused"));
      await waitFor(() => expect(screen.queryByTestId("nofunds-topup")).toBeNull());
      expect(screen.getByTestId("nofunds-card-closed")).toHaveAttribute("data-card", "paused");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the no-funds body's packs", () => {
  /** The packs read answers with `answer`'s, once `land` is called. */
  function renderPacks() {
    let land!: (answer: unknown) => void;
    let answer = new Promise<unknown>((resolve) => (land = resolve));
    const demo = createDemo({ session: "web3", handlers: { packs: () => answer } });
    renderBody(demo, 20);
    return { demo, land: (next: unknown) => land(next), again: () => void (answer = new Promise((resolve) => (land = resolve))) };
  }
  const waiting = () => screen.queryByRole("status", { name: "Loading Credits packs…" });
  const amounts = () => screen.queryAllByRole("radio").map((r) => (r as HTMLInputElement).value);

  it("shows no pack, no total and nothing to buy until the node's are in, then the node's own amounts", async () => {
    const { land } = renderPacks();
    expect(waiting()).not.toBeNull();
    expect(amounts()).toEqual([]);
    expect(screen.queryByTestId("topup-total")).toBeNull();
    expect(screen.getByTestId("nofunds-topup")).toBeDisabled();
    await act(async () => land({ packs: [{ id: "pack_5", usd: 5.99, credits: 50, order: 1 }] }));
    await waitFor(() => expect(amounts()).toEqual(["pack_5"]));
    expect(waiting()).toBeNull();
    expect(screen.getByTestId("topup-total")).toHaveTextContent("50");
    await waitFor(() => expect(screen.getByTestId("nofunds-topup")).toBeEnabled());
  });

  it.each<[string, unknown]>([
    ["can't be read", { status: 503, body: {} }],
    ["are none", { packs: [] }],
  ])("sells none when the node's %s, and reads them again on Try again", async (_why, failed) => {
    const { demo, land, again } = renderPacks();
    await act(async () => land(failed));
    const alert = await screen.findByTestId("packs-failed");
    expect(alert).toHaveTextContent("The Credits packs couldn't be loaded.");
    expect(amounts()).toEqual([]);
    // One notice and one main action: nothing to buy, and no shortfall beside it.
    expect(screen.getAllByRole("alert")).toEqual([alert]);
    expect(screen.queryByTestId("nofunds-insufficient")).toBeNull();
    expect(screen.queryByTestId("topup-total")).toBeNull();
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel", "Try again"]);
    expect(demo.shop.log.some((r) => r.name === "createPackOrder")).toBe(false);

    again();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(waiting()).not.toBeNull());
    await act(async () => land({ packs: [{ id: "pack_9", usd: 9, credits: 90, order: 1 }] }));
    await waitFor(() => expect(amounts()).toEqual(["pack_9"]));
  });
});
