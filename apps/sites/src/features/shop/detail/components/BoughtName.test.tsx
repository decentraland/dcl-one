// @vitest-environment jsdom
// What follows a used NAME bought by an email account. What is sent is tested over a chain in market/ethereum/actions.test.ts.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EthereumWallet } from "../../market/ethereum/capability";

const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, record: "open", seen: [] as unknown[] }));
vi.mock("../../market/ethereum/useEthereumPurchase", () => ({ useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), s.view) }));
vi.mock("../../market/ethereum/capability", async (original) => ({ ...(await original<object>()), useEthereumByEmail: () => true }));
const readProfile = vi.hoisted(() => vi.fn());
vi.mock("@/data/lib/catalyst/initial-profile", async (original) => ({ ...(await original<object>()), readProfile }));
const assignName = vi.hoisted(() => vi.fn());
vi.mock("@/data/lib/catalyst/assign-name", async (original) => ({ ...(await original<object>()), assignName }));
vi.mock("@/data/lib/auth/session", async (original) => ({ ...(await original<object>()), getIdentity: () => ({}) }));
const check = vi.hoisted(() => vi.fn());
const took = vi.hoisted(() => vi.fn());
vi.mock("../lib/useNameRecord", () => ({ useNameRecord: () => ({ record: s.record, checking: false, check, took }) }));
vi.mock("../../market/components/TakeRecordDialog", async (original) => ({ ...(await original<object>()), TakeRecordByEmail: ({ onClose }: { onClose(): void }) => <button onClick={onClose}>its own dialog</button> }));

const { BoughtName } = await import("./BoughtName");
type Props = Parameters<typeof BoughtName>[0];

const ACCOUNT = `0x${"A1".repeat(20)}`;
const REGISTRAR = `0x${"0E".repeat(20)}`;
const WALLET = { account: ACCOUNT } as unknown as EthereumWallet;
const ETH = { likelyFee: 5n, maxFee: 10n, balance: 10n ** 18n };
const REVIEW = { fee: { likely: 5n, max: 10n }, steps: ["take-record"] };
const FAILED = { kind: "failed", reason: "reverted", steps: [{ step: "take-record", state: "failed", fee: 4n }] };
let did: { refresh: ReturnType<typeof vi.fn>; confirmWith: ReturnType<typeof vi.fn> };
const show = (over: Record<string, unknown> = {}) => {
  s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: REVIEW, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, waitsForAnother: null, ...did, ...over };
};
const base: Props = {
  bought: { kind: "complete", item: { name: "nacho.dcl.eth", kind: "NAME" }, steps: [{ step: "buy", state: "confirmed" }] },
  txUrl: null,
  usd: {},
  token: { chainId: 1, contractAddress: REGISTRAR, tokenId: "9" },
  account: ACCOUNT,
  item: { name: "nacho.dcl.eth", kind: "NAME" },
  confirmed: 10n,
  pressedWith: { current: null },
  onClose: vi.fn(),
};
let queries: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queries}>{children}</QueryClientProvider>;
function mount(over: Partial<Props> = {}) {
  const props = { ...base, pressedWith: { current: WALLET }, onClose: vi.fn(), ...over };
  const view = render(<BoughtName {...props} />, { wrapper });
  return { onClose: props.onClose, again: (next: Record<string, unknown>) => (show(next), view.rerender(<BoughtName {...props} />)) };
}
const screenNow = () => screen.getByTestId("ethereum-send");

beforeEach(() => {
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  did = { refresh: vi.fn(async () => false), confirmWith: vi.fn(async () => true) };
  Object.assign(s, { record: "open", seen: [] });
  readProfile.mockReset().mockResolvedValue(null);
  check.mockClear();
  took.mockClear();
  show();
});
afterEach(() => vi.useRealTimers());

describe("when the NAME's record is the account's", () => {
  const taken = () => (Object.assign(s, { record: "taken" }), show({ review: null }));

  it("should offer it to the avatar, in place of shopping on", async () => {
    readProfile.mockResolvedValue({ id: "p1", metadata: { avatars: [{ name: "Ada#1234", hasClaimedName: false }] } });
    taken();
    mount({ onMyItems: vi.fn() });
    await waitFor(() => expect(screen.getByRole("button", { name: "Assign to avatar" })).not.toHaveAttribute("aria-disabled", "true"));
    expect(screen.getByRole("button", { name: "My items" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue shopping" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Assign to avatar" }));
    expect(await screen.findByText(/will change/)).toHaveTextContent("Your avatar's name will change from Ada#1234 to nacho.");
  });

  it("should keep saying how that went when the record can't be read meanwhile", async () => {
    readProfile.mockResolvedValue({ id: "p1", metadata: { avatars: [{ name: "Ada#1234", hasClaimedName: false }] } });
    let end = (_result: string) => {};
    assignName.mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
    taken();
    const { again } = mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Assign to avatar" })).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(screen.getByRole("button", { name: "Assign to avatar" }));
    fireEvent.click(await screen.findByRole("button", { name: "Assign" }));
    s.record = "unread";
    again({ review: null });
    expect(screen.getAllByText("Changing your avatar's name…")).not.toHaveLength(0);
    await act(async () => end("assigned"));
    expect(await screen.findByTestId("assign-name-done")).toHaveTextContent("Your avatar's name is now nacho.");
  });

  it("should shop on without an avatar to put it on", async () => {
    taken();
    mount();
    expect(await screen.findByRole("button", { name: "Continue shopping" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign to avatar" })).toBeNull();
  });
});

describe("when the NAME was just bought", () => {
  it("should take its record over by itself, with the wallet and the review it was confirmed for", () => {
    show({ review: null, funds: "checking", busy: true });
    const { again, onClose } = mount();
    expect(screenNow()).toHaveAttribute("data-state", "sending");
    expect(screenNow()).toHaveTextContent("Taking over its ENS record: not sent yet");
    expect(did.confirmWith).not.toHaveBeenCalled();
    again({});
    expect(did.confirmWith.mock.calls).toEqual([[WALLET, REVIEW]]);
    expect(s.seen.at(-1)).toEqual({ kind: "action", chainId: 1, action: { name: "takeRecord", args: { owner: ACCOUNT.toLowerCase(), token: { contract: REGISTRAR.toLowerCase(), tokenId: 9n } } }, item: base.item });
    again({ review: null, mustStayOpen: true, send: { kind: "sending", steps: [{ step: "take-record", state: "signing" }] } });
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).not.toHaveBeenCalled();
    again({ review: null, send: { kind: "sending", steps: [{ step: "take-record", state: "sent" }] } });
    expect(screenNow()).toHaveTextContent(/Bought.*Taking over its ENS record: waiting for the network/);
    // Once sent, it goes on without the dialog.
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(took).not.toHaveBeenCalled();
    again({ review: null, done: { kind: "record-taken", steps: [{ step: "take-record", state: "confirmed", fee: 4n }] } });
    expect(screen.getByRole("dialog", { name: /Purchase complete!/ })).toBeInTheDocument();
    expect(screenNow()).toHaveTextContent("nacho.dcl.eth is yours, and you decide where it points.");
    expect(screenNow()).toHaveTextContent("ENS record taken over");
    expect(did.confirmWith).toHaveBeenCalledOnce();
    // The NAME's page, under this dialog, reads the same.
    expect(took).toHaveBeenCalledOnce();
  });

  it.each<[string, Partial<Props>, Record<string, unknown>]>([
    ["its fee went past what was confirmed", {}, { review: { ...REVIEW, fee: { likely: 5n, max: 11n } } }],
    ["nothing was confirmed for it, as after a reload", { confirmed: null, pressedWith: { current: null } }, {}],
    ["the ETH left doesn't cover it", {}, { funds: { mana: { needed: 0n, balance: 0n }, eth: { ...ETH, balance: 1n } } }],
  ])("should ask first when %s", (_when, props, view) => {
    show(view);
    mount(props);
    expect(did.confirmWith).not.toHaveBeenCalled();
    expect(screenNow()).toHaveTextContent("nacho.dcl.eth is yours.");
    expect(screenNow()).toHaveTextContent("Another account still decides where it points. Take over its ENS record to decide it yourself.");
    fireEvent.click(screen.getByRole("button", { name: "Take over ENS record" }));
    expect(screen.getByText("its own dialog")).toBeInTheDocument();
  });

  it("should look again while the node still sees it with its seller, and then take it", async () => {
    vi.useFakeTimers();
    show({ review: null, send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] } });
    const { again } = mount();
    did.refresh.mockClear();
    expect(screenNow()).toHaveAttribute("data-state", "sending");
    await act(async () => void vi.advanceTimersByTime(3_000));
    expect(did.refresh).toHaveBeenCalledOnce();
    again({});
    expect(did.confirmWith).toHaveBeenCalledOnce();
  });

  it("should take it when the last look is the one that sees it, however long it takes", async () => {
    vi.useFakeTimers();
    const unseen = { review: null, send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] } };
    show(unseen);
    const { again } = mount();
    did.refresh.mockClear();
    for (let i = 0; i < 5; i++) {
      await act(async () => void vi.advanceTimersByTime(3_000));
      // Its answer isn't here yet, and the screen keeps the last one.
      again({ ...unseen, busy: true, funds: "checking" });
      expect(screenNow()).toHaveAttribute("data-state", "sending");
      if (i < 4) again(unseen);
    }
    expect(did.refresh).toHaveBeenCalledTimes(5);
    expect(did.confirmWith).not.toHaveBeenCalled();
    again({});
    expect(did.confirmWith).toHaveBeenCalledOnce();
  });

  it("should count the time to the next look once, whatever draws the dialog meanwhile", async () => {
    vi.useFakeTimers();
    const unseen = { review: null, send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] } };
    show(unseen);
    const { again } = mount();
    did.refresh.mockClear();
    for (let i = 0; i < 3; i++) {
      await act(async () => void vi.advanceTimersByTime(1_000));
      again(unseen);
    }
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it("should stop looking after a few times, with the NAME bought", async () => {
    vi.useFakeTimers();
    s.record = "unread";
    const unseen = { review: null, send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] } };
    show(unseen);
    const { again } = mount();
    did.refresh.mockClear();
    for (let i = 0; i < 8; i++) {
      await act(async () => void vi.advanceTimersByTime(3_000));
      again({ ...unseen, busy: true, funds: "checking" });
      again(unseen);
    }
    expect(did.refresh).toHaveBeenCalledTimes(5);
    expect(did.confirmWith).not.toHaveBeenCalled();
    expect(screenNow()).toHaveTextContent("We couldn't check who decides where it points.");
  });

  it("should read it again when the account asks for it after the looks ran out", async () => {
    vi.useFakeTimers();
    const unseen = { review: null, send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] } };
    show(unseen);
    const { again } = mount();
    for (let i = 0; i < 5; i++) {
      await act(async () => void vi.advanceTimersByTime(3_000));
      again({ ...unseen, busy: true, funds: "checking" });
      again(unseen);
    }
    did.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Take over ENS record" }));
    expect(did.refresh).toHaveBeenCalledOnce();
  });
});

describe("when the page holds how an earlier purchase of the same NAME ended", () => {
  const OLD = { review: null, done: { kind: "record-taken", steps: [{ step: "take-record", state: "confirmed", fee: 4n }] } };
  // As the store does: the old end goes at once, and what is so now comes later.
  const reads = () => did.refresh.mockImplementation(async () => (show({ review: null, funds: "checking", busy: true }), false));

  it("should read the record again, and take it over this time too", () => {
    reads();
    show(OLD);
    const { again } = mount();
    expect(did.refresh).toHaveBeenCalledOnce();
    expect(took).not.toHaveBeenCalled();
    expect(did.confirmWith).not.toHaveBeenCalled();
    expect(screenNow()).toHaveAttribute("data-state", "sending");
    again({});
    expect(did.confirmWith.mock.calls).toEqual([[WALLET, REVIEW]]);
  });

  it("should not say that the account decides where it points until it is read, with nothing confirmed for it", () => {
    reads();
    show(OLD);
    mount({ confirmed: null, pressedWith: { current: null } });
    expect(took).not.toHaveBeenCalled();
    expect(screenNow()).not.toHaveTextContent("you decide where it points");
  });

  it("should leave one that is being sent to go on", () => {
    show({ review: null, busy: true, send: { kind: "sending", steps: [{ step: "take-record", state: "sent" }] } });
    mount();
    expect(did.refresh).not.toHaveBeenCalled();
    expect(did.confirmWith).not.toHaveBeenCalled();
  });
});

describe("when taking its record over didn't go through", () => {
  it("should say what is left, and try again from here", () => {
    show({ review: null, send: FAILED });
    const { again } = mount({ confirmed: null, pressedWith: { current: null } });
    expect(screen.getByRole("dialog", { name: /Purchase complete!/ })).toBeInTheDocument();
    expect(screenNow()).toHaveTextContent(/nacho\.dcl\.eth is yours\..*ENS record not taken over.*Another account still decides/);
    expect(check).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(did.refresh).toHaveBeenCalledOnce();
    again({});
    expect(screen.getByText("its own dialog")).toBeInTheDocument();
  });

  it("should not tell it again when the dialog of the NAME's page opens", async () => {
    const { TakeRecordByEmail } = await vi.importActual<typeof import("../../market/components/TakeRecordDialog")>("../../market/components/TakeRecordDialog");
    const send = { ...FAILED };
    const page = <TakeRecordByEmail token={base.token} item={base.item} account={ACCOUNT} onClose={() => {}} />;
    show({ review: null, send });
    // Told by nobody yet: the page's dialog says it first.
    render(page, { wrapper }).unmount();
    expect(did.refresh).not.toHaveBeenCalled();
    const told = { ...FAILED };
    show({ review: null, send: told });
    const bought = render(<BoughtName {...base} confirmed={null} />, { wrapper });
    expect(screenNow()).toHaveTextContent("ENS record not taken over");
    bought.unmount();
    render(page, { wrapper });
    expect(did.refresh).toHaveBeenCalledOnce();
  });

  it.each(["fee-moved", "unconfirmed"])("should leave one that ended %s to its own dialog, which closes it all", (kind) => {
    show({ review: null, send: { kind } });
    const { onClose } = mount({ confirmed: null, pressedWith: { current: null } });
    fireEvent.click(screen.getByText("its own dialog"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("should read again who has it when that couldn't be read", () => {
    s.record = "unread";
    mount({ confirmed: null, pressedWith: { current: null } });
    expect(screen.queryByRole("button", { name: "Take over ENS record" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(check).toHaveBeenCalledOnce();
  });
});
