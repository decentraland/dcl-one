import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ShopApiError } from "../../api/client";
import { ERROR_COPY, friendlyError } from "./errors";

describe("a refusal of a reported token", () => {
  it("is the node's own sentence", () => {
    const source = readFileSync(join(__dirname, "../../../../services/catalyst/shop/src/reported.rs"), "utf8");
    for (const line of [ERROR_COPY.reported, ERROR_COPY.reportedUnknown]) expect(source).toContain(`#[error("${line}")]`);
  });

  it("is shown whichever envelope brings it", () => {
    const line = ERROR_COPY.reported;
    expect(friendlyError(new ShopApiError(line, 403, "/v1/trades", { ok: false, message: line, code: "token_reported" }, "token_reported"), "x")).toBe(line);
    expect(friendlyError(new ShopApiError("Forbidden", 403, "/v1/mana", { error: "Forbidden", message: line }, "Forbidden"), "x")).toBe(line);
    expect(friendlyError(Object.assign(new Error(line), { code: 4100 }), "x")).toBe(line);
    expect(friendlyError(new ShopApiError("Forbidden", 403, "/v1/mana", { error: "Forbidden", message: "Other" }, "Forbidden"), "x")).toBe("x");
  });
});
