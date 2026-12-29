import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ShopApiError } from "../../api/client";
import { ERROR_COPY, friendlyError } from "./errors";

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
