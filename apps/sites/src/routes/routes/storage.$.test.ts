import { expect, it } from "vitest";
import { headers, loader } from "./storage.$";

const wallet = "0x" + "1".repeat(40);
function visit(path: string, signedIn = false) {
  const request = new Request("https://unit.test" + path, { headers: signedIn ? { cookie: "dcl_wallet=" + wallet } : {} });
  try { return loader({ request } as never); }
  catch (error) { if (error instanceof Response) return error; throw error; }
}

it.each(["", "/select", "/env?realm=demo.dcl.eth", "/env?position=-7%2C9", "/scene", "/players", "/players/" + wallet])(
  "requires login and returns to /storage%s", suffix => {
    const path = "/storage" + suffix;
    const response = visit(path);
    expect(response?.status).toBe(302);
    expect(response?.headers.get("Location")).toBe("/auth/login?redirectTo=" + encodeURIComponent(path));
    expect(visit(path, true)).toBeNull();
    expect(headers()["Cache-Control"]).toBe("private, no-store");
  },
);

it("keeps invalid player paths and unknown sections out of the console", () => {
  expect(visit("/storage/players/invalid", true)?.status).toBe(404);
  expect(visit("/storage/values", true)?.status).toBe(404);
});
