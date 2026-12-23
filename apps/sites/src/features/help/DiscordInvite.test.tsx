// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscordInvite } from "./DiscordInvite";

vi.hoisted(() =>
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  }),
);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Discord challenge", () => {
  const widget = { render: vi.fn().mockReturnValue("id"), remove: vi.fn() };
  it("waits for an explicit retry after a rate limit", async () => {
    vi.clearAllMocks();
    vi.stubGlobal("hcaptcha", widget);
    render(<DiscordInvite sitekey="test" limited pending={false} submit={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toMatch(/wait a moment/);
    expect(widget.render).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(widget.render).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("unmounts expired challenges, retries and opens only the resulting invite", async () => {
    vi.clearAllMocks();
    vi.stubGlobal("hcaptcha", widget);
    const submit = vi.fn();
    const props = { sitekey: "test", pending: false, submit };
    const { rerender } = render(<DiscordInvite {...props} />);
    await waitFor(() => expect(widget.render).toHaveBeenCalledTimes(1));
    const expired = widget.render.mock.calls[0][1];
    act(() => expired["expired-callback"]());
    expect(widget.remove).toHaveBeenCalledWith("id");
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(widget.render).toHaveBeenCalledTimes(2));
    act(() => {
      expired.callback("stale");
      widget.render.mock.calls[1][1].callback("fresh");
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith("fresh");
    rerender(<DiscordInvite {...props} pending />);
    expect(screen.queryByRole("link")).toBeNull();
    rerender(<DiscordInvite {...props} invite={null} />);
    expect(screen.getByRole("alert")).toBeTruthy();
    await waitFor(() => expect(widget.render).toHaveBeenCalledTimes(3));
    rerender(<DiscordInvite {...props} invite="https://discord.com/invite/ok" />);
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://discord.com/invite/ok");
    expect(widget.remove).toHaveBeenCalledTimes(3);
  });
});
