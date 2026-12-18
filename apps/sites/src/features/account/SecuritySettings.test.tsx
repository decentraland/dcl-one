// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

const magic = vi.hoisted(() => ({ session: vi.fn<() => boolean>() }));
vi.mock("@/data/lib/auth/magic-config", () => ({ magicApiKey: () => "test-key" }));
vi.mock("@/data/lib/auth/magic-session", () => ({ magicSigningKeyFor: () => (magic.session() ? "test-key" : "") }));

import type { AuthIdentity } from "@/data/lib/auth/types";

import { SecuritySettings } from "./SecuritySettings";

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("SecuritySettings", () => {
  it("should warn never to share the key", () => {
    magic.session.mockReturnValue(true);
    render(<SecuritySettings identity={{ signer: "0x1234567890123456789012345678901234567890" } as AuthIdentity} />);
    expect(screen.getByText("Never share your private key")).toBeTruthy();
  });

  it("should offer no reveal to an account with no Magic session", () => {
    magic.session.mockReturnValue(false);
    render(<SecuritySettings identity={{ signer: "0x1234567890123456789012345678901234567890" } as AuthIdentity} />);
    expect(screen.queryByRole("link", { name: "Reveal private key" })).toBeNull();
    expect(screen.getByText(/Only an account signed in with Google, Apple, Discord or X reveals it here/)).toBeTruthy();
  });

  it("should open Magic's own reveal page in a new tab, without an opener", () => {
    magic.session.mockReturnValue(true);
    render(<SecuritySettings identity={{ signer: "0x1234567890123456789012345678901234567890" } as AuthIdentity} />);
    const reveal = screen.getByRole("link", { name: "Reveal private key" });
    expect(reveal.getAttribute("href")).toBe("https://reveal.magic.link/decentraland");
    expect(reveal.getAttribute("target")).toBe("_blank");
    expect(reveal.getAttribute("rel")).toContain("noopener");
  });
});
