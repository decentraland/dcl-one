// @vitest-environment node
import { expect, it } from "vitest";

import { testRequestHandler } from "@/core/lib/server-build.test-helper";
import * as entry from "./entry.server";
import * as root from "./root";

const page = (headers?: () => Record<string, string>) => ({ default: () => <p>page</p>, ...(headers ? { headers } : {}) });

function documentFor(path: string, headers?: () => Record<string, string>) {
  const app = testRequestHandler(entry, [
    { id: "root", path: "", module: root },
    { id: "routes/page", parentId: "root", path: path.slice(1), module: page(headers) },
  ]);
  return app(new Request(`https://dcl.test${path}`, { headers: { accept: "text/html" } }));
}

it("serves a page with no framing rule of its own framable only by this origin", async () => {
  const response = await documentFor("/somewhere");
  expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'self'");
  expect(response.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
});

it("keeps a route's stricter rule", async () => {
  const response = await documentFor("/strict", () => ({
    "Content-Security-Policy": "frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
  }));
  expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
});
