// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

import CastConsole, { type LiveBindings } from "./CastConsole";
import type { GoLiveFn, RequestPermissionsFn, ResolveTokenFn } from "./machine";

const INFO = { placeName: "Test Plaza", placeId: "p1", location: "1,2", isWorld: false };
const CREDENTIALS = { url: "wss://livekit.test", token: "jwt", roomId: "room-1", identity: "Ada" };

function setup(
  opts: { requestPermissions?: RequestPermissionsFn; goLive?: GoLiveFn; live?: Partial<LiveBindings> } = {},
) {
  const resolveToken = vi.fn<ResolveTokenFn>(async () => ({ info: INFO }));
  const requestPermissions = vi.fn<RequestPermissionsFn>(
    opts.requestPermissions ?? (async () => ({ granted: true })),
  );
  const goLive = vi.fn<GoLiveFn>(opts.goLive ?? (async () => CREDENTIALS));
  // The room's loss, as the page reports it: bound only while live.
  const room: { lose?: (removed: boolean) => void } = {};
  const shareScreen = vi.fn(async () => ({ published: true }));
  const endCast = vi.fn(async () => {});
  const live: LiveBindings = {
    goLive,
    stopShare: vi.fn(),
    bindShareEnded: () => () => {},
    bindConnectionLost: (onLost) => {
      room.lose = onLost;
      return () => {
        room.lose = undefined;
      };
    },
    micOn: true,
    cameraOn: true,
    toggleMicrophone: vi.fn(),
    toggleCamera: vi.fn(),
    devicesBusy: false,
    audioBlocked: false,
    enableAudio: vi.fn(),
    participants: 1,
    ...opts.live,
  };
  const Page = () => (
    <CastConsole
      trackCtx={{ sid: "sid", story: "cast/stream", variant: "live" }}
      token="stream-key"
      resolveToken={resolveToken}
      requestPermissions={requestPermissions}
      shareScreen={shareScreen}
      endCast={endCast}
      track={vi.fn()}
      live={live}
    />
  );
  const router = createMemoryRouter([{ path: "/cast/s/:token", Component: Page }], {
    initialEntries: ["/cast/s/stream-key"],
  });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { container, requestPermissions, goLive, shareScreen, endCast, live, room };
}

afterEach(cleanup);

describe("the Cast speaker page", () => {
  it("joins the room from one click on the visible JOIN NOW", async () => {
    const { container, requestPermissions, goLive } = setup();
    const join = await screen.findByRole("button", { name: "JOIN NOW" });
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Ada" } });
    fireEvent.click(join);

    await waitFor(() => expect(goLive).toHaveBeenCalledTimes(1));
    expect(requestPermissions).toHaveBeenCalledTimes(1);
    expect(goLive.mock.calls[0]![0]).toMatchObject({ token: "stream-key", identity: "Ada" });
    expect(await screen.findByRole("button", { name: "Leave stream" })).toBeTruthy();
    // The design is the whole UI: no second, unstyled set of controls.
    expect(container.querySelector(".cast-console__controls")).toBeNull();
  });

  it("retries blocked access from the toast and then joins without another click", async () => {
    let granted = false;
    const { goLive } = setup({ requestPermissions: async () => ({ granted }) });
    fireEvent.click(await screen.findByRole("button", { name: "JOIN NOW" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(goLive).not.toHaveBeenCalled();

    granted = true;
    fireEvent.click(retry);
    await waitFor(() => expect(goLive).toHaveBeenCalledTimes(1));
  });

  it("drives the screen share, microphone, camera and leave from the live controls", async () => {
    const { shareScreen, endCast, live } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "JOIN NOW" }));

    fireEvent.click(await screen.findByRole("button", { name: "Share screen" }));
    await waitFor(() => expect(shareScreen).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "Stop sharing" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    expect(live.toggleMicrophone).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Turn camera off" }));
    expect(live.toggleCamera).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Leave stream" }));
    await waitFor(() => expect(endCast).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Your cast has ended")).toBeTruthy();
  });
});

describe("the Cast speaker page while live", () => {
  it("says the room is reconnecting and what is wrong with a device, which can be dismissed", async () => {
    const dismissDeviceError = vi.fn();
    setup({
      live: {
        reconnecting: true,
        deviceError: { title: "Microphone unavailable", message: "Your browser is blocking the microphone." },
        dismissDeviceError,
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "JOIN NOW" }));
    expect(await screen.findByText("Reconnecting\u{2026}")).toBeTruthy();
    expect(screen.getByText("Microphone unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismissDeviceError).toHaveBeenCalledTimes(1);
  });

  it("rejoins a lost room, and tells a streamer who was sharing to share again", async () => {
    let rejoined: (c: typeof CREDENTIALS) => void = () => {};
    const { goLive, shareScreen, room } = setup({
      goLive: vi
        .fn<GoLiveFn>()
        .mockResolvedValueOnce(CREDENTIALS)
        .mockImplementationOnce(() => new Promise((resolve) => (rejoined = resolve))),
    });
    fireEvent.click(await screen.findByRole("button", { name: "JOIN NOW" }));
    fireEvent.click(await screen.findByRole("button", { name: "Share screen" }));
    await screen.findByRole("button", { name: "Stop sharing" });

    act(() => room.lose?.(false));
    expect(await screen.findByText("Reconnecting your cast\u{2026}")).toBeTruthy();
    expect(screen.getByText(/Your screen share stopped: share it again/)).toBeTruthy();
    expect(goLive).toHaveBeenCalledTimes(2);

    await act(async () => rejoined(CREDENTIALS));
    expect(await screen.findByText("Your screen share stopped")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Leave stream" })).toBeTruthy();
    // The toast's own action shares again, and the notice goes with it.
    const again = screen.getAllByRole("button", { name: "Share screen" }).find((b) => b.className.includes("toastaction"));
    fireEvent.click(again!);
    await waitFor(() => expect(shareScreen).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText("Your screen share stopped")).toBeNull());
  });

  it("lets the streamer leave while a rejoin is under way", async () => {
    const { endCast, room } = setup({
      goLive: vi
        .fn<GoLiveFn>()
        .mockResolvedValueOnce(CREDENTIALS)
        .mockImplementationOnce(() => new Promise(() => {})),
    });
    fireEvent.click(await screen.findByRole("button", { name: "JOIN NOW" }));
    await screen.findByRole("button", { name: "Leave stream" });
    act(() => room.lose?.(false));
    const rejoin = await screen.findByText("Reconnecting your cast\u{2026}");
    expect(rejoin.textContent).not.toContain("screen share");
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(endCast).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Your cast has ended")).toBeTruthy();
  });

  it("ends a streamer the room removed as closed, with no way to rejoin the old link", async () => {
    const { goLive, room } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "JOIN NOW" }));
    await screen.findByRole("button", { name: "Leave stream" });
    act(() => room.lose?.(true));
    expect(await screen.findByText("Your cast was closed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rejoin" })).toBeNull();
    expect(goLive).toHaveBeenCalledTimes(1);
  });
});
