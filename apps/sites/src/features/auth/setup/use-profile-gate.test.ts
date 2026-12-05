// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { profileStateMock } from "@/data/lib/catalyst/social/profile.test-utils";

import { setIdentity } from "@/data/lib/auth/session";

import { quickSetupPath } from "./profile-gate";
import { useProfileGate } from "./use-profile-gate";

const SIGNER = `0x${"AB".repeat(20)}`;
const REFERRER = `0x${"cd".repeat(20)}`;
const PAGE = "/auth/requests/123e4567-e89b-42d3-a456-426614174000";
const replace = vi.fn();
const reload = vi.fn();
const signIn = (signer: string) =>
  setIdentity({ signer, ephemeral: { address: REFERRER, privateKey: "0x01" }, expiration: new Date(Date.now() + 60_000).toISOString(), authChain: [] });
const OPTS = { onboardingToExplorer: false, daoPeer: "https://peer.decentraland.org" };

/** A profile answer the test gives when it chooses. */
function pending() {
  let answer: (state: "complete" | "unknown") => void = () => {};
  profileStateMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  return (state: "complete" | "unknown") => act(async () => answer(state));
}

beforeEach(() => {
  const search = `?flow=deeplink&referrer=${REFERRER}`;
  vi.stubGlobal("location", { href: `http://localhost${PAGE}${search}`, origin: "http://localhost", pathname: PAGE, search, replace, reload });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setIdentity(null);
  replace.mockReset();
  reload.mockReset();
});

describe("useProfileGate", () => {
  it("sends the session's account without a named profile to the setup, back to this page without the referrer", async () => {
    profileStateMock.mockResolvedValueOnce("incomplete");
    signIn(SIGNER);
    const { result } = renderHook(() => useProfileGate(OPTS));
    let goesOn: boolean | undefined;
    await act(async () => void (goesOn = await result.current.check(SIGNER)));
    expect(goesOn).toBe(false);
    expect(replace).toHaveBeenCalledExactlyOnceWith(quickSetupPath(`${PAGE}?flow=deeplink`, REFERRER));
    expect(profileStateMock).toHaveBeenCalledWith(SIGNER.toLowerCase(), expect.objectContaining({ daoPeer: OPTS.daoPeer }));
    expect(result.current).toMatchObject({ state: "checking", account: SIGNER.toLowerCase() });
  });

  it("sends another account without a named profile to sign in as itself, or stops beside another session", async () => {
    profileStateMock.mockResolvedValue("incomplete");
    const { result } = renderHook(() => useProfileGate(OPTS));
    await act(async () => void (await result.current.check(SIGNER)));
    expect(replace).toHaveBeenCalledExactlyOnceWith(`/auth/login?redirectTo=${encodeURIComponent(`${PAGE}?flow=deeplink`)}&referrer=${REFERRER}`);
    signIn(REFERRER);
    await act(async () => expect(await result.current.check(SIGNER)).toBe(false));
    expect(result.current).toMatchObject({ state: "other_account", account: SIGNER.toLowerCase() });
    expect(replace).toHaveBeenCalledOnce();
  });

  it("reloads the page to retry when it has no network peer to read the profile from", async () => {
    profileStateMock.mockResolvedValueOnce("unknown");
    const { result } = renderHook(() => useProfileGate({ ...OPTS, daoPeer: null }));
    await act(async () => void (await result.current.check(SIGNER)));
    act(() => result.current.retry());
    expect(reload).toHaveBeenCalledOnce();
    expect(profileStateMock).toHaveBeenCalledOnce();
  });

  it("does nothing with an answer that comes after the page is gone", async () => {
    const answer = pending();
    const { result, unmount } = renderHook(() => useProfileGate(OPTS));
    void act(() => void result.current.check(SIGNER));
    unmount();
    await answer("complete");
    expect(result.current.state).toBe("checking");
    expect(replace).not.toHaveBeenCalled();
  });

  it("checks again on retry, from unknown through checking to ready, and not again for that account", async () => {
    profileStateMock.mockResolvedValueOnce("unknown");
    const { result } = renderHook(() => useProfileGate(OPTS));
    await act(async () => void (await result.current.check(SIGNER)));
    expect(result.current.state).toBe("unknown");
    const answer = pending();
    act(() => result.current.retry());
    expect(result.current.state).toBe("checking");
    await answer("complete");
    expect(result.current).toMatchObject({ state: "ready", account: SIGNER.toLowerCase() });
    await act(async () => expect(await result.current.check(SIGNER.toLowerCase())).toBe(true));
    expect(profileStateMock).toHaveBeenCalledTimes(2);
  });

  it("drops an older account's answer for a newer account's check", async () => {
    const older = pending();
    const { result } = renderHook(() => useProfileGate(OPTS));
    void act(() => void result.current.check(SIGNER));
    const other = `0x${"ef".repeat(20)}`;
    const newer = pending();
    void act(() => void result.current.check(other));
    await older("complete");
    expect(result.current).toMatchObject({ state: "checking", account: other });
    await newer("unknown");
    expect(result.current).toMatchObject({ state: "unknown", account: other });
  });

  it("joins a check of the account already being checked", async () => {
    const answer = pending();
    const { result } = renderHook(() => useProfileGate(OPTS));
    let checks: Promise<boolean>[] = [];
    act(() => void (checks = [result.current.check(SIGNER), result.current.check(SIGNER.toLowerCase())]));
    await answer("complete");
    expect(await Promise.all(checks)).toEqual([true, true]);
    expect(profileStateMock).toHaveBeenCalledOnce();
  });

  it("is ready at once with no account to check", async () => {
    const { result } = renderHook(() => useProfileGate(OPTS));
    expect(result.current.state).toBe("checking");
    await act(async () => expect(await result.current.check(null)).toBe(true));
    expect(result.current).toMatchObject({ state: "ready", account: null });
    expect(profileStateMock).not.toHaveBeenCalled();
  });
});
