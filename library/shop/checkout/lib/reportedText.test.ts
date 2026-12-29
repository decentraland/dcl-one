import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ShopApiError } from "../../api/client";
import { ERROR_COPY, friendlyError } from "./errors";

describe("a request the signer refuses because the sign-in changed", () => {
  const moved = Object.assign(new Error("x"), { name: "WalletAccountChangedError" });
  const refused = Object.assign(new Error("Unauthorized"), { code: 4100 });

  it("tells a wallet's owner what to do with it", () => {
    expect([moved, refused].map((e) => friendlyError(e, "It failed."))).toEqual([ERROR_COPY.otherAccount, ERROR_COPY.walletUnauthorized]);
  });

  it("says only that it failed to an email account, which has no wallet to unlock or to switch", () => {
    expect([moved, refused].map((e) => friendlyError(e, "It failed.", { inApp: true }))).toEqual(["It failed.", "It failed."]);
  });
});

describe("a refusal of a reported token or a flagged item", () => {
  it.each([
    ["../../../../services/catalyst/shop/src/reported.rs", [ERROR_COPY.reported, ERROR_COPY.reportedUnknown]],
    ["../../../../services/catalyst/shop/src/market/moderation.rs", [ERROR_COPY.unavailable, ERROR_COPY.unavailableUnknown]],
  ])("is the node's own sentence in %s", (file, lines) => {
    const source = readFileSync(join(__dirname, file), "utf8");
    for (const line of lines) expect(source).toContain(`#[error("${line}")]`);
  });

  it.each([ERROR_COPY.reported, ERROR_COPY.unavailable])("is shown whichever envelope brings it: %s", (line) => {
    expect(friendlyError(new ShopApiError(line, 403, "/v1/trades", { ok: false, message: line, code: "token_reported" }, "token_reported"), "x")).toBe(line);
    expect(friendlyError(new ShopApiError("Forbidden", 403, "/v1/mana", { error: "Forbidden", message: line }, "Forbidden"), "x")).toBe(line);
    expect(friendlyError(Object.assign(new Error(line), { code: 4100 }), "x")).toBe(line);
    expect(friendlyError(new ShopApiError("Forbidden", 403, "/v1/mana", { error: "Forbidden", message: "Other" }, "Forbidden"), "x")).toBe("x");
  });
});
