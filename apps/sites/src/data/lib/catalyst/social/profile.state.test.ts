import { afterEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({ postPublicJSON: vi.fn() }));
vi.mock("../client", async (original) => ({
  ...(await original<typeof import("../client")>()),
  postPublicJSON: client.postPublicJSON,
}));

import { profileState } from "./profile";

const PEER = "https://peer.example.org";

/** The Decentraland peer's own answer for an account with no profile. */
const PROFILE_NOT_FOUND = () => Response.json({ error: "Not Found", message: "Profile not found" }, { status: 404 });

/** The Decentraland peer's answer to its profile read: no profile unless told otherwise. */
function dao(answer: () => Response = PROFILE_NOT_FOUND) {
  return vi.fn(async () => answer()) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

const ADDRESS = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";

afterEach(() => vi.resetAllMocks());

describe("profileState", () => {
  it("reads the lowercased wallet's active entity on the content server", async () => {
    client.postPublicJSON.mockResolvedValue([]);
    await profileState(ADDRESS.toUpperCase().replace("0X", "0x"), { daoPeer: PEER, fetchImpl: dao() });
    expect(client.postPublicJSON).toHaveBeenCalledWith(
      "/content/entities/active",
      { pointers: [ADDRESS] },
      expect.anything(),
    );
  });

  it.each([
    ["no profile", [], "incomplete"],
    ["a profile without avatars", [{ metadata: { avatars: [] } }], "incomplete"],
    ["an avatar without a name", [{ metadata: { avatars: [{ userId: ADDRESS }] } }], "incomplete"],
    ["a named avatar", [{ metadata: { avatars: [{ name: "Ada" }] } }], "complete"],
    ["an empty name, which counts as set", [{ metadata: { avatars: [{ name: "" }] } }], "complete"],
    ["an answer that is not a list", { avatars: [] }, "unknown"],
  ])("reads %s", async (_, answer, expected) => {
    client.postPublicJSON.mockResolvedValue(answer);
    expect(await profileState(ADDRESS, { daoPeer: PEER, fetchImpl: dao() })).toBe(expected);
  });

  it("asks the Decentraland peer only when this node has no named profile", async () => {
    const peer = dao();
    client.postPublicJSON.mockResolvedValue([{ metadata: { avatars: [{ name: "Ada" }] } }]);
    await profileState(ADDRESS, { daoPeer: PEER, fetchImpl: peer });
    expect(peer).not.toHaveBeenCalled();
    client.postPublicJSON.mockResolvedValue([]);
    await profileState(ADDRESS, { daoPeer: PEER, fetchImpl: peer });
    expect(peer).toHaveBeenCalledWith(`${PEER}/lambdas/profiles/${ADDRESS}`, expect.anything());
  });

  it.each([
    ["a named profile", () => Response.json({ avatars: [{ name: "Grace" }] }), "complete"],
    ["an unnamed profile", () => Response.json({ avatars: [{ userId: ADDRESS }] }), "incomplete"],
    ["its own not-found", PROFILE_NOT_FOUND, "incomplete"],
    ["its not-found in the error", () => Response.json({ error: "profile NOT found" }, { status: 404 }), "incomplete"],
    ["a bare not-found", () => Response.json({ error: "Not Found" }, { status: 404 }), "unknown"],
    ["a not-found of something else", () => Response.json({ message: "Entity not found" }, { status: 404 }), "unknown"],
    ["a 404 it can't read", () => new Response("<html>Not Found</html>", { status: 404 }), "unknown"],
    ["a failure", () => new Response("unavailable", { status: 503 }), "unknown"],
    ["a not-found in a failure", () => Response.json({ message: "Profile not found" }, { status: 500 }), "unknown"],
    ["a profile in a status other than 200", () => Response.json({ avatars: [] }, { status: 203 }), "unknown"],
    ["a 404 that is not a not-found", () => Response.json({ error: "Gone" }, { status: 404 }), "unknown"],
    ["an answer it can't read", () => Response.json({ ok: true }), "unknown"],
  ])("takes the Decentraland peer's word on %s missing here", async (_, answer, expected) => {
    client.postPublicJSON.mockResolvedValue([]);
    expect(await profileState(ADDRESS, { daoPeer: PEER, fetchImpl: dao(answer) })).toBe(expected);
  });

  it("says unknown, asking no peer, when the node's network names none", async () => {
    const peer = dao();
    client.postPublicJSON.mockResolvedValue([]);
    expect(await profileState(ADDRESS, { daoPeer: null, fetchImpl: peer })).toBe("unknown");
    expect(peer).not.toHaveBeenCalled();
  });

  it("says unknown when the node can't answer", async () => {
    client.postPublicJSON.mockRejectedValue(new Error("503"));
    expect(await profileState(ADDRESS, { daoPeer: PEER, fetchImpl: dao() })).toBe("unknown");
  });

  it("says unknown once the caller gives up", async () => {
    client.postPublicJSON.mockImplementation(
      (_path: string, _body: unknown, opts: { signal: AbortSignal }) =>
        new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(opts.signal.reason))),
    );
    const controller = new AbortController();
    const state = profileState(ADDRESS, { signal: controller.signal, daoPeer: PEER, fetchImpl: dao() });
    controller.abort();
    expect(await state).toBe("unknown");
  });
});
