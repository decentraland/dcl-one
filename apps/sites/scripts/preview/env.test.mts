import process from "node:process";
import { expect, it, vi } from "vitest";

vi.mock("node:process", () => ({ default: { env: {} } }));
vi.mock("./built.mts", () => ({
  DOCS_DIR: "/preview-docs",
  default: { backend: "https://node.example", abgenCdn: "https://cdn.example/preview" },
}));

it("passes the preview build's ABGen base to Sites before the server loads", async () => {
  await import("./env.mts");
  expect(process.env.PUBLIC_ABGEN_CDN).toBe("https://cdn.example/preview");
});
