// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nativeConfirmationCode, nativeReaderHash } from "@/data/lib/auth/native-request";

const ACCOUNT = "0x1234567890abcdef1234567890abcdef12345678";
const SIGNATURE = `0x${"ab".repeat(65)}`;
const personalSign = vi.hoisted(() => vi.fn());

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => ({ address: ACCOUNT, isConnected: true }) }));
vi.mock("@/data/lib/auth/thirdweb/session", () => ({
  getThirdwebSession: () => ({ token: "tw-session-token", address: ACCOUNT }),
}));
vi.mock("@/data/lib/auth/thirdweb/signer", () => ({ makeInAppSigner: () => ({ personalSign }) }));
vi.mock("@/features/components/auth/signin-store", () => ({ openSignIn: vi.fn() }));

import AuthNativeRoute from "./auth.native";

const fetchRelay = vi.fn<typeof fetch>();

function request(over: Record<string, string> = {}) {
  return {
    id: "123e4567-e89b-42d3-a456-426614174000",
    ephemeral: "0x00000000000000000000000000000000000000ab",
    expiration: new Date(Date.now() + 3_600_000).toISOString(),
    reader: nativeReaderHash("22".repeat(32)),
    ...over,
  };
}

function open(fields: Record<string, string>) {
  const path = `/auth/native?${new URLSearchParams(fields).toString()}`;
  window.history.replaceState(null, "", path);
  const Stub = createRoutesStub([{ path: "/auth/native", Component: AuthNativeRoute }]);
  return render(<Stub initialEntries={[path]} />);
}

function wrongCode(code: string): string {
  return code === "000000" ? "000001" : "000000";
}

beforeEach(() => {
  personalSign.mockResolvedValue(SIGNATURE);
  fetchRelay.mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchRelay);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("when a signed-in person opens a native sign-in request", () => {
  it("should not sign until the code the app shows is entered", async () => {
    const fields = request();
    open(fields);
    const authorize = (await screen.findByRole("button", { name: "Authorize" })) as HTMLButtonElement;

    expect(authorize.disabled).toBe(true);
    fireEvent.click(authorize);
    fireEvent.change(screen.getByLabelText("Enter the code the app shows"), {
      target: { value: wrongCode(nativeConfirmationCode(fields)) },
    });
    fireEvent.click(authorize);

    expect(authorize.disabled).toBe(true);
    expect(personalSign).not.toHaveBeenCalled();
    expect(fetchRelay).not.toHaveBeenCalled();
  });

  it("should say that a complete code does not match, and stop saying it once it does", async () => {
    const fields = request();
    const code = nativeConfirmationCode(fields);
    open(fields);
    await screen.findByRole("button", { name: "Authorize" });
    const input = screen.getByLabelText("Enter the code the app shows");

    fireEvent.change(input, { target: { value: wrongCode(code).slice(0, 5) } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(input, { target: { value: wrongCode(code) } });
    expect(screen.getByRole("alert").textContent).toContain("That code does not match this request");
    fireEvent.change(input, { target: { value: code } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("should sign and address the answer to the requester once the code matches", async () => {
    const fields = request();
    const code = nativeConfirmationCode(fields);
    open(fields);
    const authorize = (await screen.findByRole("button", { name: "Authorize" })) as HTMLButtonElement;

    fireEvent.change(screen.getByLabelText("Enter the code the app shows"), {
      target: { value: `${code.slice(0, 3)} ${code.slice(3)}` },
    });
    expect(authorize.disabled).toBe(false);
    fireEvent.click(authorize);

    await waitFor(() => expect(fetchRelay).toHaveBeenCalledOnce());
    expect(personalSign).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`Ephemeral address: ${fields.ephemeral}`));
    expect(JSON.parse(String(fetchRelay.mock.calls[0]?.[1]?.body))).toMatchObject({
      id: fields.id,
      signer: ACCOUNT,
      signature: SIGNATURE,
      reader: fields.reader,
    });
  });

  it("should show the session key and when it stops being valid", async () => {
    const fields = request();
    open(fields);
    await screen.findByRole("button", { name: "Authorize" });

    expect(screen.getByText("0x0000\u{2026}00ab")).toBeTruthy();
    expect(screen.getByText(new Date(fields.expiration).toLocaleString())).toBeTruthy();
  });

  it("should refuse a link that asks for longer than a session", async () => {
    open(request({ expiration: new Date(Date.now() + 31 * 24 * 3_600_000).toISOString() }));

    expect(await screen.findByText("Invalid request")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Authorize" })).toBeNull();
  });

  it("should tell an app that sends no reader to update instead of to start again", async () => {
    const { reader: _reader, ...fields } = request();
    open(fields);

    expect(await screen.findByText("Update the app")).toBeTruthy();
    expect(screen.queryByText("Invalid request")).toBeNull();
    expect(screen.queryByRole("button", { name: "Authorize" })).toBeNull();
  });

  it("should call a link that misses more than the reader invalid", async () => {
    const { reader: _reader, ephemeral: _ephemeral, ...fields } = request();
    open(fields);

    expect(await screen.findByText("Invalid request")).toBeTruthy();
    expect(screen.queryByText("Update the app")).toBeNull();
  });
});
