// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

const magic = vi.hoisted(() => ({ keyFor: vi.fn<(account: string) => string>() }));
vi.mock("@/data/lib/auth/magic-session", () => ({ magicSigningKeyFor: magic.keyFor }));

import { useMagicAccount } from "./useMagicAccount";

const MAGIC = "0x1111111111111111111111111111111111111111";
const WALLET = "0x2222222222222222222222222222222222222222";

afterEach(() => vi.resetAllMocks());

describe("useMagicAccount", () => {
  describe("when the account changes from a Magic account to a wallet", () => {
    it("should never answer the wallet with the Magic account's answer", () => {
      magic.keyFor.mockImplementation((account) => (account === MAGIC ? "test-key" : ""));
      const seen: (boolean | undefined)[] = [];
      const { rerender } = renderHook(({ address }) => {
        const answer = useMagicAccount(address);
        seen.push(answer);
        return answer;
      }, { initialProps: { address: MAGIC } });
      expect(seen.at(-1)).toBe(true);

      seen.length = 0;
      rerender({ address: WALLET });
      expect(seen).not.toContain(true);
      expect(seen.at(-1)).toBe(false);
    });
  });
});
