// @vitest-environment jsdom
// The dialog and its button. What is published, and when it is refused, is tested in data/lib/catalyst/assign-name.test.ts.
import "../test-setup";
import type { ComponentProps } from "react";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useProfileIdentity } from "@/data/lib/auth/use-profile-name";
import type { AssignNameResult } from "@/data/lib/catalyst/assign-name";
import { ShopHarness as Harness } from "../land/testkit-react";

/** The land harness, over the page's query client, fresh for each test. */
let queries: QueryClient;
beforeEach(() => void (queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })));
const ShopHarness = (props: ComponentProps<typeof Harness>) => (
  <QueryClientProvider client={queries}>
    <Harness {...props} />
  </QueryClientProvider>
);

const did = vi.hoisted(() => ({ header: vi.fn(), read: vi.fn(), assign: vi.fn(), identity: vi.fn() }));
vi.mock("@/data/lib/catalyst/initial-profile", async (original) => ({ ...(await original<object>()), readProfile: did.read }));
vi.mock("@/data/lib/catalyst/assign-name", async (original) => ({ ...(await original<object>()), assignName: did.assign }));
vi.mock("@/data/lib/catalyst/social/profile", async (original) => ({ ...(await original<object>()), fetchProfile: did.header }));
vi.mock("@/data/lib/auth/session", async (original) => ({ ...(await original<object>()), getIdentity: did.identity }));
const { useAssignName } = await import("./AssignName");

const BUYER = `0x${"0b".repeat(20)}`;
const SESSION = { signer: BUYER };
const profile = (over: Record<string, unknown> = {}, id = "p1") => ({ id, metadata: { avatars: [{ name: "Ada#1234", hasClaimedName: false, ...over }] } });
const onClose = vi.fn();
const onSignIn = vi.fn();

function Bought({ name = "Nacho.dcl.eth", account = BUYER }: { name?: string; account?: string | null }) {
  const assign = useAssignName({ name, account }, onClose);
  if (assign.dialog) return assign.dialog;
  return (
    <main>
      Bought
      {assign.action ? (
        <button type="button" disabled={assign.action.loading} onClick={assign.action.onClick}>
          {assign.action.label}
        </button>
      ) : null}
    </main>
  );
}
const show = (props: Parameters<typeof Bought>[0] = {}) =>
  render(
    <ShopHarness session="web2" account={BUYER} host={{ onSignIn }}>
      <Bought {...props} />
    </ShopHarness>,
  );
const press = async (name: string) => {
  await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name }));
};
/** Opens the dialog and presses Assign, which ends in `result`. */
async function assign(result: AssignNameResult) {
  did.assign.mockResolvedValueOnce(result);
  show();
  await press("Assign to avatar");
  await press("Assign");
}

beforeEach(() => {
  did.read.mockReset().mockResolvedValue(profile());
  did.assign.mockReset();
  did.identity.mockReset().mockReturnValue(SESSION);
  onClose.mockClear();
  onSignIn.mockClear();
});

describe("the Assign to avatar button", () => {
  it.each<[string, () => void, Parameters<typeof Bought>[0]]>([
    ["the account has no avatar", () => did.read.mockResolvedValue(null), {}],
    ["its avatar has the NAME already", () => did.read.mockResolvedValue(profile({ name: "Nacho", hasClaimedName: true })), {}],
  ])("goes when %s", async (_when, given, props) => {
    given();
    show(props);
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
  });

  it("isn't there without the account that bought it", () => {
    show({ account: null });
    expect(screen.queryByRole("button")).toBeNull();
    expect(did.read).not.toHaveBeenCalled();
  });

  it("stays when the avatar can't be read: the dialog says so and reads it again", async () => {
    did.read.mockRejectedValue(new Error("offline"));
    show();
    await press("Assign to avatar");
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't load your avatar. Nacho is already yours.");
    did.read.mockResolvedValue(profile());
    await press("Try again");
    expect(await screen.findByText(/will change/)).toBeInTheDocument();
  });
});

describe("the Assign to avatar dialog", () => {
  it("assigns the NAME over the profile it showed, and Done leaves", async () => {
    await assign("assigned");
    expect(await screen.findByTestId("assign-name-done")).toHaveTextContent("Your avatar's name is now Nacho.");
    expect(did.assign.mock.calls).toEqual([[SESSION, BUYER, "Nacho", "p1"]]);
    await press("Done");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows the NAME in the page's header at once", async () => {
    did.header.mockResolvedValue({ name: "Ada", hasClaimedName: false, ethAddress: BUYER });
    did.assign.mockResolvedValueOnce("assigned");
    const Header = () => <header>{useProfileIdentity(BUYER, true).name}</header>;
    render(
      <ShopHarness session="web2" account={BUYER} host={{ onSignIn }}>
        <Header />
        <Bought />
      </ShopHarness>,
    );
    expect(await screen.findByText("Ada")).toBeInTheDocument();
    await press("Assign to avatar");
    await press("Assign");
    await screen.findByTestId("assign-name-done");
    expect(await screen.findByText("Nacho", { selector: "header" })).toBeInTheDocument();
  });

  it("keeps the question and the focus when the buyer comes back to the tab", async () => {
    show();
    await press("Assign to avatar");
    const button = await screen.findByRole("button", { name: "Assign" });
    button.focus();
    did.read.mockClear().mockReturnValue(new Promise(() => {}));
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    focusManager.setFocused(undefined);
    expect(did.read).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Assign" })).toBe(button);
    expect(button).toHaveFocus();
  });

  it("sends once, and can't be closed meanwhile", async () => {
    let end = (_result: AssignNameResult) => {};
    did.assign.mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
    show();
    await press("Assign to avatar");
    const button = await screen.findByRole("button", { name: "Assign" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findAllByText("Changing your avatar's name…")).not.toHaveLength(0);
    expect(screen.queryByRole("button")).toBeNull();
    expect(did.assign).toHaveBeenCalledOnce();
    end("assigned");
    expect(await screen.findByTestId("assign-name-done")).toBeInTheDocument();
  });

  it("never mentions a wallet", async () => {
    for (const result of ["changed", "not-ready", "worn", "failed", "session", "unconfirmed"] as const) {
      await assign(result);
      await screen.findByTestId(result === "unconfirmed" ? "assign-name-unconfirmed" : "assign-name-failed");
      expect(screen.getByRole("dialog")).not.toHaveTextContent(/wallet|sign(ature|ing)\b/i);
      cleanup();
    }
  });

  it.each<[AssignNameResult, string, string]>([
    ["changed", "Your avatar changed while you were here.", "Check the name and try again."],
    ["not-ready", "Your NAME isn't ready to use yet.", "Try again in a few minutes."],
    ["worn", "Your avatar is wearing an item you no longer own.", "Change it in your backpack, then try again."],
    ["failed", "We couldn't change your avatar's name.", ""],
  ])("says why it ended %s, and asks again over the avatar as it is now", async (result, title, text) => {
    await assign(result);
    expect(await screen.findByRole("alert")).toHaveTextContent(`${title}${text} Nacho is already yours.`);
    did.read.mockResolvedValue(profile({ name: "Bea#1234" }, "p2"));
    await press("Try again");
    expect(await screen.findByText(/will change/)).toHaveTextContent("from Bea#1234 to Nacho.");
    did.assign.mockResolvedValueOnce("assigned");
    await press("Assign");
    await screen.findByTestId("assign-name-done");
    expect(did.assign.mock.lastCall).toEqual([SESSION, BUYER, "Nacho", "p2"]);
  });

  it("asks for the buyer's session when it ended, and assigns nothing", async () => {
    did.identity.mockReturnValue(null);
    show();
    await press("Assign to avatar");
    await press("Assign");
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Sign in again with the account that bought this NAME\.$/);
    expect(did.assign).not.toHaveBeenCalled();
    await press("Sign in");
    expect(onSignIn).toHaveBeenCalledOnce();
  });

  it("never offers to repeat a change that may have been made", async () => {
    await assign("unconfirmed");
    expect(await screen.findByTestId("assign-name-unconfirmed")).toHaveTextContent("We couldn't confirm the change.It may already be done: check your avatar's name in a few minutes. Nacho is yours either way.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
