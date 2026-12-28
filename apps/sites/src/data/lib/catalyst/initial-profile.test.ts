import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verifyMessage } from "viem";
import { createIdentityFromPrivateKey } from "../auth/identity";
import type { AuthIdentity } from "../auth/types";
import { getIdentity } from "../auth/session";
import { hashV1 } from "./deployment";
import { readProfile, saveInitialProfile, starterAvatars } from "./initial-profile";

vi.mock("../auth/session", () => ({ getIdentity: vi.fn() }));

const avatar = {
  bodyShape: "urn:decentraland:off-chain:base-avatars:BaseMale",
  wearables: [], emotes: [], snapshots: { body: "old" },
};
const starter = { body: "BaseMale", image: "body.png", avatar };
let identity: AuthIdentity;
const request = vi.fn<typeof fetch>();

function row(name = "", pointer = identity.signer) {
  return {
    type: "profile", pointers: [pointer], id: "before",
    metadata: { avatars: [{ name, avatar, version: 7, description: "keep me" }] },
  };
}

beforeEach(async () => {
  identity = await createIdentityFromPrivateKey(`0x${"12".repeat(32)}`);
  vi.mocked(getIdentity).mockReturnValue(identity);
  vi.stubGlobal("fetch", request.mockReset());
});
afterEach(() => { vi.unstubAllGlobals(); });

it.each([null, "incomplete"])("signs, publishes and confirms a %s profile", async kind => {
  const existing = row();
  existing.metadata.avatars[0].avatar = { ...avatar, bodyShape: "original" };
  const before = kind ? [existing] : [];
  const response = Response.json({});
  const cancel = vi.spyOn(response.body!, "cancel");
  request.mockResolvedValueOnce(Response.json(before))
    .mockResolvedValueOnce(Response.json(before))
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(Response.json([row("Ada")]));
  const previous = await readProfile(identity.signer);
  await saveInitialProfile(identity, previous, starter, "Ada");
  const [url, init] = request.mock.calls[2];
  expect(url).toMatch(/\/content\/entities$/);
  const form = init!.body as FormData;
  const id = String(form.get("entityId"));
  const file = form.get(id) as File;
  expect(await hashV1(new Uint8Array(await file.arrayBuffer()))).toBe(id);
  const entity = JSON.parse(await file.text());
  expect(entity.pointers).toEqual([identity.signer]);
  const player = entity.metadata.avatars[0];
  expect(player).toMatchObject({
    name: "Ada", userId: identity.signer, ethAddress: identity.signer,
    version: kind ? 8 : 1, description: kind ? "keep me" : "",
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(player.avatar.bodyShape).toBe(kind ? "original" : avatar.bodyShape);
  expect(player.avatar).not.toHaveProperty("snapshots");
  expect(await verifyMessage({
    address: identity.ephemeral.address as `0x${string}`, message: id,
    signature: form.get("authChain[2][signature]") as `0x${string}`,
  })).toBe(true);
  expect(request).toHaveBeenCalledTimes(4);
});

it.each([[{}], [[null]], [[1]], [[2, 3]]])("rejects malformed active responses %j", async raw => {
  request.mockResolvedValueOnce(Response.json(raw));
  await expect(readProfile(identity.signer)).rejects.toThrow();
});

it("does not publish if a profile appeared or changed in another tab", async () => {
  request.mockResolvedValueOnce(Response.json([row("Ada")])).mockResolvedValueOnce(Response.json([row()]));
  await saveInitialProfile(identity, null, starter, "Grace");
  await expect(saveInitialProfile(identity, null, starter, "Grace")).rejects.toThrow("changed");
  expect(request).toHaveBeenCalledTimes(2);
});

it("checks the current session before submitting", async () => {
  request.mockResolvedValueOnce(Response.json([]));
  vi.mocked(getIdentity).mockReturnValue(null);
  await expect(saveInitialProfile(identity, null, starter, "Grace")).rejects.toThrow("Session");
  expect(request).toHaveBeenCalledTimes(1);
});

it("rechecks uncertain writes instead of blindly deploying again", async () => {
  request.mockResolvedValueOnce(Response.json([])).mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce(Response.json([row("Grace")]));
  await expect(saveInitialProfile(identity, null, starter, "Grace")).rejects.toThrow();
  await saveInitialProfile(identity, null, starter, "Grace");
  expect(request).toHaveBeenCalledTimes(3);
});

it("only offers requested default profiles", async () => {
  request.mockResolvedValueOnce(Response.json([row("", "default100"), row("Someone")]));
  expect(await starterAvatars()).toEqual([{ ...starter, image: expect.stringContaining("/entities/before/body.png") }]);
});

it("rejects a refused deployment without a confirmation read", async () => {
  request.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(new Response("Rejected", { status: 400 }));
  await expect(saveInitialProfile(identity, null, starter, "Ada")).rejects.toThrow("400");
  expect(request).toHaveBeenCalledTimes(2);
});

it("reports an unconfirmed write when the active profile is still absent", async () => {
  request.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json([]));
  await expect(saveInitialProfile(identity, null, starter, "Ada")).rejects.toThrow("Profile not confirmed");
});
