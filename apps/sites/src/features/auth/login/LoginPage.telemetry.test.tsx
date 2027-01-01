// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { storeReferrer } from "@/core/lib/referrer";
import { setIdentity } from "@/data/lib/auth/session";
import { ThirdwebError, ThirdwebUnreachableError } from "@/data/lib/auth/thirdweb/api";

vi.hoisted(() => {
  // The resend test calls the clock's `use*` helpers, which React Refresh's transform signs like hooks.
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  });
});

const auth = vi.hoisted(() => ({
  inAppAvailable: true,
  startEmailSignIn: vi.fn(async (_email: string) => {}),
  // As the real one, it says when the code was accepted, before the session is signed.
  verifyEmailSignIn: vi.fn(async (_email: string, _code: string, opts?: { onCodeAccepted?: () => void }) => {
    opts?.onCodeAccepted?.();
    return { signer: "0xabc" } as unknown;
  }),
  connectWalletConnect: vi.fn(),
}));
vi.mock("@/data/lib/auth/context", () => ({ useAuth: () => auth }));
const magic = vi.hoisted(() => ({ start: vi.fn(async () => {}) }));
vi.mock("./magic", async (original) => ({ ...(await original<typeof import("./magic")>()), startMagicSignIn: magic.start }));
const tracker = vi.hoisted(() => ({
  loginClick: vi.fn(),
  loginSuccess: vi.fn(),
  loginError: vi.fn(),
  otpVerified: vi.fn(),
  otpFailed: vi.fn(),
  otpResent: vi.fn(),
  handoffSucceeded: vi.fn(),
}));
vi.mock("../telemetry", () => ({ useAuthTracker: () => tracker }));
const attribution = vi.hoisted(() => vi.fn());
vi.mock("@/core/lib/telemetry/track", async (original) => ({
  ...(await original<typeof import("@/core/lib/telemetry/track")>()),
  setAuthAttribution: attribution,
}));

import LoginPage from "./LoginPage";

const SIGNER = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";
const INVITER = "0x1111111111111111111111111111111111111111";

function installWallet(answer: (req: { method: string }) => unknown) {
  (window as { ethereum?: unknown }).ethereum = { isMetaMask: true, request: vi.fn(async (req: { method: string }) => answer(req)) };
}

beforeEach(() => {
  vi.stubGlobal("location", {
    href: "http://localhost:3000/auth/login",
    origin: "http://localhost:3000",
    pathname: "/auth/login",
    search: "",
    hash: "",
    assign: vi.fn(),
    replace: vi.fn(),
  });
  localStorage.clear();
  sessionStorage.clear();
  setIdentity(null);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete (window as { ethereum?: unknown }).ethereum;
});

async function sendCode(email = "jane.doe@example.com") {
  fireEvent.change(screen.getByPlaceholderText("Enter Your Email"), { target: { value: email } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "NEXT" }));
  });
}

async function typeCode(code = "123456") {
  await act(async () => {
    fireEvent.paste(screen.getByTestId("otp-input-0"), { clipboardData: { getData: () => code } });
  });
}

describe("the sign-in page's events", () => {
  it("an email sign-in: the click, the verified code and the success, with no e-mail", async () => {
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
    await sendCode();
    expect(tracker.loginClick).toHaveBeenCalledWith("email", "web2");
    await typeCode();
    expect(tracker.otpVerified).toHaveBeenCalledTimes(1);
    // On the website the click carries the method, as upstream's success does without it.
    expect(tracker.loginSuccess).toHaveBeenCalledWith("0xabc", "web2");
    expect(tracker.loginClick.mock.invocationCallOrder[0]).toBeLessThan(tracker.otpVerified.mock.invocationCallOrder[0]);
    expect(tracker.otpVerified.mock.invocationCallOrder[0]).toBeLessThan(tracker.loginSuccess.mock.invocationCallOrder[0]);
    for (const call of Object.values(tracker).flatMap((spy) => spy.mock.calls)) {
      expect(JSON.stringify(call)).not.toContain("jane.doe@example.com");
    }
  });

  it("a code that couldn't be sent is a sign-in error", async () => {
    const down = new Error("Failed to fetch");
    auth.startEmailSignIn.mockRejectedValueOnce(down);
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
    await sendCode();
    expect(tracker.loginError).toHaveBeenCalledExactlyOnceWith(down, "Error sending verification code");
    expect(tracker.otpVerified).not.toHaveBeenCalled();
  });

  it("a refused code is an OTP failure, and no success", async () => {
    const refused = new Error("The code is wrong");
    auth.verifyEmailSignIn.mockRejectedValueOnce(refused);
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
    await sendCode();
    await typeCode();
    // The tracker gets the failure itself and sends only its category (telemetry.test.ts).
    expect(tracker.otpFailed).toHaveBeenCalledWith(refused);
    expect(tracker.loginSuccess).not.toHaveBeenCalled();
  });

  it("a good code whose session then fails to sign is a failed sign-in, not a refused code", async () => {
    const unsigned = new Error("Failed to sign the session");
    auth.verifyEmailSignIn.mockImplementationOnce(async (_email, _code, opts) => {
      opts?.onCodeAccepted?.();
      throw unsigned;
    });
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
    await sendCode();
    await typeCode();
    expect(tracker.otpVerified).toHaveBeenCalledTimes(1);
    expect(tracker.otpFailed).not.toHaveBeenCalled();
    expect(tracker.loginError).toHaveBeenCalledExactlyOnceWith(unsigned, "Email code sign-in");
    expect(tracker.loginSuccess).not.toHaveBeenCalled();
  });

  it("counts a resend once the new code is on its way, and not a refused one", async () => {
    // The modal's 90-second resend cooldown ticks on timeouts this test drives.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
      await sendCode();
      const waitOutCooldown = async () => {
        for (let second = 0; second < 91; second += 1) {
          await act(async () => {
            vi.advanceTimersByTime(1_000);
          });
        }
      };
      const resend = () => screen.getByRole("button", { name: /resend/i });
      await waitOutCooldown();
      let finishResend!: () => void;
      auth.startEmailSignIn.mockImplementationOnce(() => new Promise<void>((resolve) => (finishResend = resolve)));
      await act(async () => {
        fireEvent.click(resend());
      });
      expect(auth.startEmailSignIn).toHaveBeenCalledTimes(2);
      expect(tracker.otpResent).not.toHaveBeenCalled();
      await act(async () => finishResend());
      expect(tracker.otpResent).toHaveBeenCalledTimes(1);

      await waitOutCooldown();
      auth.startEmailSignIn.mockRejectedValueOnce(new Error("Too many requests for jane.doe@example.com"));
      await act(async () => {
        fireEvent.click(resend());
      });
      expect(auth.startEmailSignIn).toHaveBeenCalledTimes(3);
      expect(tracker.otpResent).toHaveBeenCalledTimes(1);
      // The refused resend is a sign-in error, as upstream's handler counted it.
      expect(tracker.loginError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), "Error resending OTP");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["too many codes", new ThirdwebError("Failed to send OTP", 429)],
    ["a lost connection", new ThirdwebUnreachableError("thirdweb request failed: Failed to fetch")],
  ])("reports each refused request for a code once, where it happened: %s", async (_case, refused) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
      auth.startEmailSignIn.mockRejectedValueOnce(refused);
      await sendCode();
      expect(tracker.loginError.mock.calls).toEqual([[refused, "Error sending verification code"]]);
      auth.startEmailSignIn.mockRejectedValueOnce(refused);
      await sendCode();
      expect(tracker.loginError).toHaveBeenCalledTimes(2);

      await sendCode();
      expect(tracker.loginError).toHaveBeenCalledTimes(2);
      for (let second = 0; second < 91; second += 1) {
        await act(async () => {
          vi.advanceTimersByTime(1_000);
        });
      }
      auth.startEmailSignIn.mockRejectedValueOnce(refused);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /resend/i }));
      });
      expect(tracker.loginError.mock.calls.slice(2)).toEqual([[refused, "Error resending OTP"]]);
      expect(tracker.otpFailed).not.toHaveBeenCalled();
      expect(JSON.stringify(tracker.loginError.mock.calls)).not.toContain("jane.doe");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report a test account's code that the mobile BFF could not send, first or resent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refusal = () => new Response(JSON.stringify({ error: "Too many requests" }), { status: 429 });
      const bff = vi.fn(async () => refusal());
      vi.stubGlobal("fetch", bff);
      const handoff = {
        mobile: { authRequestId: null, userId: null, sessionId: null },
        sessionMs: 86_400_000,
        testAuth: { emailDomain: "test.example", bffUrl: "https://bff.example" },
        onSignedIn: vi.fn(),
      };
      render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" handoff={handoff} />);
      await sendCode("qa@test.example");
      expect(screen.getByRole("alert").textContent).toBe("Too many requests");

      bff.mockImplementationOnce(async () => new Response(null, { status: 200 }));
      await sendCode("qa@test.example");
      for (let second = 0; second < 91; second += 1) {
        await act(async () => {
          vi.advanceTimersByTime(1_000);
        });
      }
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /resend/i }));
      });
      expect(screen.getByRole("alert").textContent).toBe("Too many requests");
      expect(auth.startEmailSignIn).not.toHaveBeenCalled();
      expect(tracker.loginError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a browser wallet sign-in: the click, then the success", async () => {
    let accounts: string[] = [];
    installWallet((req) => {
      if (req.method === "eth_accounts") return accounts;
      if (req.method === "eth_requestAccounts") return (accounts = [SIGNER]);
      if (req.method === "personal_sign") return `0x${"11".repeat(65)}`;
      return null;
    });
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue with MetaMask" }));
    });
    expect(tracker.loginClick).toHaveBeenCalledWith("metamask", "web3");
    expect(tracker.loginSuccess).toHaveBeenCalledWith(SIGNER, "web3");
    expect(tracker.loginClick.mock.invocationCallOrder[0]).toBeLessThan(tracker.loginSuccess.mock.invocationCallOrder[0]);
  });

  it("a wallet that fails is a Login Error, handed the failure to categorize", async () => {
    installWallet((req) => {
      if (req.method === "eth_accounts") return [];
      throw new Error("window.ethereum.enable is not a function");
    });
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue with MetaMask" }));
    });
    expect(tracker.loginError).toHaveBeenCalledWith(expect.objectContaining({ message: "window.ethereum.enable is not a function" }), "Browser wallet sign-in");
    expect(tracker.loginSuccess).not.toHaveBeenCalled();
  });

  it("in the mobile app's sign-in, leaves the success to the handoff and hands over how the session was made", async () => {
    const onSignedIn = vi.fn();
    render(
      <LoginPage
        redirectTo="/auth/mobile"
        layoutVariant="two-options"
        magicApiKey="pk_example123"
        handoff={{ mobile: { authRequestId: null, userId: null, sessionId: null }, sessionMs: 1_000, testAuth: null, onSignedIn }}
      />,
    );
    await sendCode();
    await typeCode();
    expect(tracker.loginSuccess).not.toHaveBeenCalled();
    expect(onSignedIn).toHaveBeenCalledWith(expect.objectContaining({ signer: "0xabc" }), { type: "web2", method: "email" });
  });

  it("doesn't count the mobile app's own launch of its method as a click, and keeps the method on its success", async () => {
    const onSignedIn = vi.fn();
    render(
      <LoginPage
        redirectTo="/auth/mobile"
        layoutVariant="two-options"
        magicApiKey="pk_example123"
        loginMethod="google"
        handoff={{ mobile: { authRequestId: null, userId: "app-user", sessionId: "app-session" }, sessionMs: 1_000, testAuth: null, onSignedIn }}
      />,
    );
    await act(async () => {});
    expect(magic.start).toHaveBeenCalledTimes(1);
    expect(tracker.loginClick).not.toHaveBeenCalled();
    // A method the reader picks on the page is still their click.
    await sendCode();
    expect(tracker.loginClick).toHaveBeenCalledExactlyOnceWith("email", "web2");
    await typeCode();
    expect(onSignedIn).toHaveBeenCalledWith(expect.anything(), { type: "web2", method: "email" });
  });

  it("credits the stored invite on the mobile app's sign-in, with the app's ids", async () => {
    storeReferrer(INVITER);
    render(
      <LoginPage
        redirectTo="/auth/mobile"
        layoutVariant="two-options"
        magicApiKey="pk_example123"
        handoff={{ mobile: { authRequestId: null, userId: "app-user", sessionId: "app-session" }, sessionMs: 1_000, testAuth: null, onSignedIn: vi.fn() }}
      />,
    );
    await act(async () => {});
    expect(attribution).toHaveBeenLastCalledWith({ mobileUserId: "app-user", mobileSessionId: "app-session", referrer: INVITER });
  });

  it("counts a social sign-in the site can't start, for want of a Magic key, as a login error", async () => {
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey={null} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Google/ }));
    });
    expect(tracker.loginClick).toHaveBeenCalledWith("google", "web2");
    expect(tracker.loginError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "Social sign-in is not configured on this site." }),
      "Social sign-in",
    );
    expect(magic.start).not.toHaveBeenCalled();
  });

  it("the Explorer's pick on the website is still counted as the reader's click", async () => {
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" loginMethod="google" />);
    await act(async () => {});
    expect(magic.start).toHaveBeenCalledTimes(1);
    expect(tracker.loginClick).toHaveBeenCalledExactlyOnceWith("google", "web2");
  });

  it("a social sign-in's click is web2", async () => {
    render(<LoginPage redirectTo="/" layoutVariant="two-options" magicApiKey="pk_example123" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Google/ }));
    });
    expect(tracker.loginClick).toHaveBeenCalledWith("google", "web2");
    expect(magic.start).toHaveBeenCalled();
  });
});
