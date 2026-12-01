// @vitest-environment jsdom
// Two pages of one browser open on the same relayed tip, as two tabs would be: they share the browser's storage and its
// Web Locks (a fake one here, since jsdom has none), and the node's auth API and relayer.
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { createRoutesStub, type LoaderFunction } from "react-router";
import { encodeFunctionData } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { setIdentity } from "@/data/lib/auth/session";

import { getDeepLinkTarget } from "../lib/auth-deeplink";
import { MANA_ABI } from "../lib/auth-relay-abis";
import type { SubmissionOutcome } from "../lib/auth-relayed-submissions";
import { installFakeLocks, type FakeLocks } from "../lib/auth-web-locks-fixture";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

// A page waits three minutes for another tab's submission: a test that holds a page past that wait shortens it.
const submitterWait = vi.hoisted(() => ({ ms: null as number | null }));
vi.mock("../lib/auth-relayed-submissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth-relayed-submissions")>();
  return {
    ...actual,
    awaitRelayedSubmission: (requestId: string, waitMs: number, orphaned: SubmissionOutcome) =>
      actual.awaitRelayedSubmission(requestId, submitterWait.ms ?? waitMs, orphaned),
  };
});

vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => ({ disconnect: vi.fn(async () => {}) }) }));
vi.mock("@/data/lib/auth/walletconnect", () => ({ hasWalletConnect: () => false, pairWalletConnectForApproval: vi.fn() }));

import AuthRequestRoute from "./auth.requests.$id";

const REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000";
const ACCOUNT = "0x1234567890abcdef1234567890abcdef12345678";
const RECIPIENT = "0x00000000000000000000000000000000000000aa";
const POLYGON_MANA = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4";
const SIGNATURE = `0x${"ab".repeat(64)}1b`;
const TX_HASH = `0x${"cd".repeat(32)}`;
const RECORD_KEY = `dcl:auth:relayed-call:v1:${REQUEST_ID}`;
const LOCK = `dcl-auth-relay:${REQUEST_ID}`;

const tip = encodeFunctionData({ abi: MANA_ABI, functionName: "transfer", args: [RECIPIENT, 10n ** 19n] });
const tipRequest = { method: "eth_sendTransaction", params: [{ from: ACCOUNT, to: POLYGON_MANA, data: tip }] };

type Call = { url: string; method: string; body: unknown };

/**
 * The node: the auth API holds the request pending until an outcome is posted, then answers that it was fulfilled; the
 * relayer answers each post when the test says so.
 */
function node() {
  const calls: Call[] = [];
  const relayAnswers: Array<(res: Response) => void> = [];
  let answered = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
      calls.push({ url, method: init?.method ?? "GET", body });
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      if (url.endsWith(`/v2/requests/${REQUEST_ID}`)) {
        if (answered) return json({ error: "The request has already been fulfilled" }, 400);
        return json({ expiration: new Date(Date.now() + 120_000).toISOString(), code: 7, sender: ACCOUNT, ...tipRequest });
      }
      if (url.endsWith("/validation")) return json({ requiresValidation: false });
      if (url.endsWith("/outcome")) {
        if (answered) return json({ error: "The request has already been fulfilled" }, 400);
        answered = true;
        return json({});
      }
      if (url === "/transactions-api/v1/transactions") return new Promise<Response>((resolve) => relayAnswers.push(resolve));
      if (url.startsWith("/places/")) return json({ ok: true, data: [] });
      if (url === "/rpc/polygon") {
        const rpc = body as { id: number; method: string; params: [{ to: string; data: string }] };
        if (rpc.method === "eth_getCode") return json({ jsonrpc: "2.0", id: rpc.id, result: "0x" });
        if (rpc.params[0].data.startsWith("0x2d0335ab")) return json({ jsonrpc: "2.0", id: rpc.id, result: `0x${"0".repeat(63)}5` });
        return json({ jsonrpc: "2.0", id: rpc.id, result: `0x${"0".repeat(64)}` });
      }
      return json({ error: "unexpected" }, 500);
    }),
  );
  return {
    calls,
    relayPosts: () => calls.filter((c) => c.url === "/transactions-api/v1/transactions"),
    outcomes: () => calls.filter((c) => c.url.endsWith("/outcome")).map((c) => c.body),
    /** The relayer answers its oldest unanswered post with the transaction's hash. */
    sendHash: () => relayAnswers.shift()?.(new Response(JSON.stringify({ ok: true, txHash: TX_HASH }))),
    /** The request is answered elsewhere: another device, say. */
    answerElsewhere: () => {
      answered = true;
    },
  };
}

/** A browser wallet whose signatures the test gives, in the order they were asked for. */
function browserWallet() {
  const pending: Array<() => void> = [];
  const request = vi.fn(async ({ method }: { method: string; params?: unknown[] }) => {
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ACCOUNT];
    if (method === "eth_signTypedData_v4") return new Promise<string>((resolve) => pending.push(() => resolve(SIGNATURE)));
    throw new Error(`unexpected ${method}`);
  });
  (window as { ethereum?: unknown }).ethereum = { request };
  return {
    signatures: () => request.mock.calls.filter(([{ method }]) => method === "eth_signTypedData_v4").length,
    sign: () => pending.shift()?.(),
  };
}

/** A page open on the request, as a tab of this browser. */
function openPage() {
  const path = `/auth/requests/${REQUEST_ID}`;
  vi.stubGlobal("location", {
    href: `http://localhost${path}`,
    origin: "http://localhost",
    pathname: path,
    search: "",
    hash: "",
    replace: vi.fn(),
    reload: vi.fn(),
  });
  const loaded = {
    id: REQUEST_ID,
    valid: true,
    host: "localhost",
    loginMethod: "",
    isDeepLink: false,
    deepLinkIdValid: true,
    bridgeOnly: false,
    authRequestId: null,
    authApiUrl: "/auth-api",
    target: getDeepLinkTarget(new URLSearchParams()),
  };
  const Stub = createRoutesStub([
    { id: "request", path: "/auth/requests/:id", Component: AuthRequestRoute, loader: (() => loaded) as LoaderFunction },
  ]);
  const view = render(<Stub initialEntries={[path]} hydrationData={{ loaderData: { request: loaded } }} />);
  return within(view.container);
}

type Page = ReturnType<typeof openPage>;

async function confirm(page: Page) {
  const button = await page.findByRole("button", { name: "Confirm & send" });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
}

let locks: FakeLocks;

beforeEach(() => {
  locks = installFakeLocks();
  localStorage.clear();
  setIdentity(null);
  delete (window as { ethereum?: unknown }).ethereum;
});

afterEach(() => {
  submitterWait.ms = null;
  locks.uninstall();
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("a relayed tip open in two pages of one browser", () => {
  it("is relayed once when both pages approve it at the same time, and both show the hash the app gets", async () => {
    const relay = node();
    const wallet = browserWallet();
    const first = openPage();
    const second = openPage();
    await confirm(first);
    await waitFor(() => expect(wallet.signatures()).toBe(1));
    await confirm(second);
    await waitFor(() => expect(wallet.signatures()).toBe(2));
    // Both signatures come in together: each page tries to submit.
    wallet.sign();
    wallet.sign();
    await waitFor(() => expect(relay.relayPosts()).toHaveLength(1));
    expect(await second.findByText(/is being sent from another tab/)).toBeTruthy();
    relay.sendHash();
    expect(await first.findByText(/tip sent to/)).toBeTruthy();
    expect(await second.findByText(/tip sent to/)).toBeTruthy();
    await waitFor(() => expect(relay.outcomes()).toContainEqual({ sender: ACCOUNT, result: TX_HASH }));
    expect(relay.outcomes().every((body) => (body as { result?: string }).result === TX_HASH)).toBe(true);
    expect(relay.relayPosts()).toHaveLength(1);
  });

  it("is relayed once when the second page approves after the first one delivered, and asks for no second signature", async () => {
    const relay = node();
    const wallet = browserWallet();
    const first = openPage();
    const second = openPage();
    await second.findByRole("button", { name: "Confirm & send" });
    await confirm(first);
    await waitFor(() => expect(wallet.signatures()).toBe(1));
    wallet.sign();
    await waitFor(() => expect(relay.relayPosts()).toHaveLength(1));
    relay.sendHash();
    expect(await first.findByText(/tip sent to/)).toBeTruthy();
    await waitFor(() => expect(relay.outcomes()).toEqual([{ sender: ACCOUNT, result: TX_HASH }]));

    // The second page still shows the tip as it loaded it, pending.
    await confirm(second);
    expect(await second.findByText(/tip sent to/)).toBeTruthy();
    expect(wallet.signatures()).toBe(1);
    expect(relay.relayPosts()).toHaveLength(1);
    // The app already has the hash: nothing is posted again.
    expect(relay.outcomes()).toHaveLength(1);
  });

  it("asks for no signature once the request was answered elsewhere, without a record in this browser", async () => {
    const relay = node();
    const wallet = browserWallet();
    const page = openPage();
    await page.findByRole("button", { name: "Confirm & send" });
    relay.answerElsewhere();
    await confirm(page);
    expect(await page.findByText("This request was already handled")).toBeTruthy();
    expect(wallet.signatures()).toBe(0);
    expect(relay.relayPosts()).toHaveLength(0);
    expect(relay.outcomes()).toHaveLength(0);
  });

  it("gives the app the hash when a second page opens while the first one waits for the relayer", async () => {
    const relay = node();
    const wallet = browserWallet();
    const first = openPage();
    await confirm(first);
    await waitFor(() => expect(wallet.signatures()).toBe(1));
    wallet.sign();
    await waitFor(() => expect(relay.relayPosts()).toHaveLength(1));

    // Opened while the relayer hasn't answered: it waits for the first page rather than call the outcome unknown.
    const second = openPage();
    expect(await second.findByText(/is being sent from another tab/)).toBeTruthy();
    expect(second.queryByRole("button", { name: "Confirm & send" })).toBeNull();
    expect(relay.outcomes()).toHaveLength(0);

    relay.sendHash();
    expect(await second.findByText(/tip sent to/)).toBeTruthy();
    await waitFor(() => expect(relay.outcomes()).toContainEqual({ sender: ACCOUNT, result: TX_HASH }));
    expect(relay.outcomes().every((body) => (body as { result?: string }).result === TX_HASH)).toBe(true);
    expect(wallet.signatures()).toBe(1);
    expect(relay.relayPosts()).toHaveLength(1);
  });

  it("tells the app nothing while the submitting page holds on past the wait, and gives it the hash once that page answers", async () => {
    submitterWait.ms = 50;
    const relay = node();
    const wallet = browserWallet();
    const first = openPage();
    await confirm(first);
    await waitFor(() => expect(wallet.signatures()).toBe(1));
    wallet.sign();
    await waitFor(() => expect(relay.relayPosts()).toHaveLength(1));

    // The first page still holds the request when the second one's wait ends: its relayer hasn't answered, or the
    // browser froze it. It may yet record a hash, so the second page settles nothing for it.
    const second = openPage();
    expect(await second.findByText(/is still being sent from another tab/)).toBeTruthy();
    expect(second.queryByRole("button", { name: "Confirm & send" })).toBeNull();
    expect(relay.outcomes()).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(RECORD_KEY) ?? "null")).toMatchObject({ outcome: null, delivered: false });
    // Checking again while the first page still holds on waits again, and settles nothing either.
    fireEvent.click(second.getByRole("button", { name: "Check again" }));
    expect(second.getByText(/is being sent from another tab/)).toBeTruthy();
    expect(await second.findByText(/is still being sent from another tab/)).toBeTruthy();
    expect(relay.outcomes()).toHaveLength(0);

    // The first page hears back, records the hash and lets go: the app gets the hash.
    relay.sendHash();
    expect(await first.findByText(/tip sent to/)).toBeTruthy();
    await waitFor(() => expect(relay.outcomes()).toEqual([{ sender: ACCOUNT, result: TX_HASH }]));
    fireEvent.click(second.getByRole("button", { name: "Check again" }));
    expect(await second.findByText(/tip sent to/)).toBeTruthy();
    expect(relay.outcomes()).toEqual([{ sender: ACCOUNT, result: TX_HASH }]);
    expect(wallet.signatures()).toBe(1);
    expect(relay.relayPosts()).toHaveLength(1);
  });

  it("calls the outcome unknown once the page that submitted it is gone without an answer", async () => {
    const relay = node();
    browserWallet();
    // A page claimed the submission and went away before the relayer answered: its record, and no lock held.
    localStorage.setItem(
      RECORD_KEY,
      JSON.stringify({ sender: ACCOUNT, outcome: null, delivered: false, expiresAt: Date.now() + 120_000 }),
    );
    const page = openPage();
    expect(await page.findByText("We couldn't confirm the tip was sent")).toBeTruthy();
    expect(page.queryByRole("button", { name: "Confirm & send" })).toBeNull();
    await waitFor(() =>
      expect(relay.outcomes()).toEqual([{ sender: ACCOUNT, error: { code: 999, message: expect.stringMatching(/may still go through/) } }]),
    );
    expect(relay.relayPosts()).toHaveLength(0);
  });

  it("relays nothing in a browser without Web Locks, and says so", async () => {
    locks.uninstall();
    const relay = node();
    const wallet = browserWallet();
    const page = openPage();
    await confirm(page);
    await waitFor(() => expect(wallet.signatures()).toBe(1));
    wallet.sign();
    expect(await page.findByText("The request couldn't be completed")).toBeTruthy();
    expect(page.getByText(/nothing was sent/)).toBeTruthy();
    expect(relay.relayPosts()).toHaveLength(0);
    expect(localStorage.getItem(RECORD_KEY)).toBeNull();
  });
});

describe("a relayed tip whose wallet answers after the request expired", () => {
  /** From now on the clock reads `ahead` ms later, or only once `when` holds. */
  function clockJumps(ahead: number, when: () => boolean = () => true) {
    const now = Date.now.bind(Date);
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now() + (when() ? ahead : 0));
    onTestFinished(() => spy.mockRestore());
  }

  it("relays nothing for a signature given after the request expired, and shows it expired", async () => {
    const relay = node();
    const wallet = browserWallet();
    const page = openPage();
    await confirm(page);
    await waitFor(() => expect(wallet.signatures()).toBe(1));
    // The wallet's prompt stays open past the request's two minutes.
    clockJumps(121_000);
    wallet.sign();
    expect(await page.findByText("This request expired")).toBeTruthy();
    expect(relay.relayPosts()).toHaveLength(0);
    expect(relay.outcomes()).toHaveLength(0);
    expect(localStorage.getItem(RECORD_KEY)).toBeNull();
    await waitFor(() => expect(locks.isHeld(LOCK)).toBe(false));
  });

  it("relays nothing when the request expires between the claim and the post", async () => {
    const relay = node();
    const wallet = browserWallet();
    const page = openPage();
    await confirm(page);
    await waitFor(() => expect(wallet.signatures()).toBe(1));
    // The request lapses just after this page claimed its submission, before the post.
    clockJumps(121_000, () => localStorage.getItem(RECORD_KEY) !== null);
    wallet.sign();
    expect(await page.findByText("This request expired")).toBeTruthy();
    expect(relay.relayPosts()).toHaveLength(0);
    expect(relay.outcomes()).toHaveLength(0);
    // Nothing went out: the claim is let go.
    expect(localStorage.getItem(RECORD_KEY)).toBeNull();
    await waitFor(() => expect(locks.isHeld(LOCK)).toBe(false));
  });
});
