import { describe, expect, it } from "vitest";

import { headers } from "./auth.quick-setup";

describe("/auth/quick-setup's document", () => {
  it("is never cached and never framed: it deploys the account's profile", () => {
    expect(headers()).toEqual({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    });
  });
});
