import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentityFromPrivateKey } from "../auth/identity";
import { getIdentity } from "../auth/session";
import type { AuthIdentity } from "../auth/types";
import { assignName } from "./assign-name";

vi.mock("../auth/session", () => ({ getIdentity: vi.fn() }));

const SERVER_NOW = Date.parse("2026-12-29T12:00:00Z");
const NOT_OWNED = JSON.stringify({ errors: ["The following names (Nacho) are not owned by the address 0x1."] });
const WORN = JSON.stringify({ errors: ["The following items (urn:decentraland:matic:collections-v2:0x1:0) are not owned by the address 0x1."] });
const NEWER = JSON.stringify({ errors: ["There is a newer entity pointed by one or more of the pointers you provided."] });
const LIMITED = JSON.stringify({ errors: ["Entity rate limited (entityId=a pointers=b)."] });

type Row = { id: string; type: string; pointers: string[]; timestamp: number; metadata: { avatars: [Record<string, unknown>]; [key: string]: unknown } };

let identity: AuthIdentity;
/** The content server: what is active, how it answers each deployment, and every one it was sent. */
let server: { active: Row | null; answers: (() => Response | Promise<Response>)[]; sent: Row[]; reads: number; onRead?(n: number): void; date: string | null };
let clock: number;
const wait = vi.fn(async (ms: number) => void (clock += ms));
const assign = (over: { account?: string; shown?: string } = {}) =>
  assignName(identity, over.account ?? identity.signer, "Nacho", over.shown ?? "before", { wait, now: () => clock });

/** Stores what was sent, its keys in another order, as a JSON column gives them back. */
const store = () => {
  const last = server.sent.at(-1)!;
  const [player] = last.metadata.avatars;
  server.active = { ...last, metadata: { ...last.metadata, avatars: [Object.fromEntries(Object.entries(player).reverse())] } };
  return Response.json({});
};
const refuse = (body: string, status = 400) => () => new Response(body, { status });

beforeEach(async () => {
  identity = await createIdentityFromPrivateKey(`0x${"12".repeat(32)}`);
  vi.mocked(getIdentity).mockReturnValue(identity);
  clock = SERVER_NOW;
  wait.mockClear();
  server = {
    active: {
      id: "before",
      type: "profile",
      pointers: [identity.signer.toLowerCase()],
      timestamp: SERVER_NOW - 86_400_000,
      metadata: {
        extra: "kept",
        avatars: [{ name: "Ada#1234", hasClaimedName: false, version: 7, description: "keep me", links: [{ title: "a", url: "b" }], avatar: { bodyShape: "male", wearables: ["hat"], emotes: [{ slot: 0, urn: "wave" }], snapshots: { body: "old" } } }],
      },
    },
    answers: [],
    sent: [],
    reads: 0,
    date: new Date(SERVER_NOW).toUTCString(),
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/entities/active")) {
      server.reads += 1;
      server.onRead?.(server.reads);
      return Response.json(server.active ? [server.active] : [], { headers: server.date ? { date: server.date } : {} });
    }
    const form = init.body as FormData;
    const id = String(form.get("entityId"));
    server.sent.push({ ...JSON.parse(await (form.get(id) as File).text()), id });
    return (server.answers.shift() ?? store)();
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("assigning a NAME to the avatar", () => {
  it("publishes the profile with the NAME claimed and everything else as it was", async () => {
    const before = structuredClone(server.active!);
    expect(await assign()).toBe("assigned");
    expect(server.sent).toHaveLength(1);
    const [old] = before.metadata.avatars;
    expect(server.sent[0]).toMatchObject({ type: "profile", pointers: before.pointers, timestamp: SERVER_NOW });
    expect(server.sent[0]!.metadata).toEqual({ extra: "kept", avatars: [{ ...old, name: "Nacho", hasClaimedName: true, version: 8, avatar: { bodyShape: "male", wearables: ["hat"], emotes: [{ slot: 0, urn: "wave" }] } }] });
  });

  it("gives an avatar saved without emotes the empty list the server asks for", async () => {
    server.active!.metadata.avatars[0]!.avatar = { bodyShape: "male", wearables: ["hat"] };
    expect(await assign()).toBe("assigned");
    expect(server.sent[0]!.metadata.avatars[0]!.avatar).toEqual({ bodyShape: "male", wearables: ["hat"], emotes: [] });
  });

  it("goes right after a profile saved by a device a few minutes ahead, at once", async () => {
    server.active!.timestamp = SERVER_NOW + 300_000;
    expect(await assign()).toBe("assigned");
    expect(server.sent.map((e) => e.timestamp)).toEqual([SERVER_NOW + 300_001]);
    expect(wait).not.toHaveBeenCalled();
  });

  it("goes by the server's clock when this device's runs ahead, and by the device's when the server's can't be read", async () => {
    clock = SERVER_NOW + 600_000;
    await assign();
    expect(server.sent[0]!.timestamp).toBe(SERVER_NOW);
    server.active = { ...server.active!, id: "before", timestamp: 1, metadata: { avatars: [{ name: "Ada" }] } };
    server.date = null;
    await assign();
    expect(server.sent[1]!.timestamp).toBe(SERVER_NOW + 600_000);
  });

  it("sends nothing when the avatar already has the NAME", async () => {
    server.active!.metadata.avatars[0] = { name: "Nacho", hasClaimedName: true };
    expect(await assign()).toBe("assigned");
    expect(server.sent).toEqual([]);
  });

  it("claims a NAME the avatar was only called by", async () => {
    server.active!.metadata.avatars[0] = { name: "Nacho", hasClaimedName: false };
    expect(await assign()).toBe("assigned");
    expect(server.sent).toHaveLength(1);
  });

  it("sends nothing without a profile", async () => {
    server.active = null;
    expect(await assign()).toBe("failed");
    expect(server.sent).toEqual([]);
  });

  it.each([1, 2])("sends nothing over a profile saved elsewhere before read %i", async (at) => {
    server.onRead = (n) => {
      if (n === at) server.active = { ...server.active!, id: "elsewhere" };
    };
    expect(await assign()).toBe("changed");
    expect(server.sent).toEqual([]);
  });

  it("sends nothing for another account's session, an ended one, or one about to end", async () => {
    expect(await assign({ account: `0x${"9".repeat(40)}` })).toBe("session");
    vi.mocked(getIdentity).mockReturnValue(null);
    expect(await assign()).toBe("session");
    identity = { ...identity, expiration: new Date(Date.now() + 30_000).toISOString() };
    vi.mocked(getIdentity).mockReturnValue(identity);
    expect(await assign()).toBe("session");
    expect(server.sent).toEqual([]);
  });

  it("checks the session again right before sending", async () => {
    server.onRead = (n) => {
      if (n === 2) vi.mocked(getIdentity).mockReturnValue(null);
    };
    expect(await assign()).toBe("session");
    expect(server.sent).toEqual([]);
  });

  it("tries again while the NAME isn't seen as the account's, each time newer and over a fresh read", async () => {
    server.answers = [refuse(NOT_OWNED), refuse(NOT_OWNED)];
    expect(await assign()).toBe("assigned");
    const stamps = server.sent.map((e) => e.timestamp);
    expect(stamps).toHaveLength(3);
    expect(stamps[1]! - stamps[0]!).toBeGreaterThanOrEqual(1_000);
    expect(stamps[2]! - stamps[1]!).toBeGreaterThanOrEqual(1_000);
    expect(server.reads).toBeGreaterThanOrEqual(6);
    for (const [ms] of wait.mock.calls) expect(ms).toBeGreaterThan(3_000);
  });

  it("gives up on a NAME that isn't seen within a minute", async () => {
    server.answers = Array.from({ length: 50 }, () => refuse(NOT_OWNED));
    expect(await assign()).toBe("not-ready");
    expect(clock - SERVER_NOW).toBeLessThanOrEqual(60_000);
  });

  it.each([
    ["an item the account no longer owns", WORN, 400, "worn"],
    ["the server not being able to ask the chain", "{}", 503, "failed"],
    ["any other reason", "{}", 400, "failed"],
  ] as const)("doesn't try again when refused for %s", async (_, body, status, result) => {
    server.answers = [refuse(body, status)];
    expect(await assign()).toBe(result);
    expect(server.sent).toHaveLength(1);
  });

  it("reads the profile after a rate limit: stored by an earlier try, or not", async () => {
    server.answers = [() => (store(), refuse(LIMITED)())];
    expect(await assign()).toBe("assigned");
    server.active = { ...server.active!, id: "before", timestamp: 1, metadata: { avatars: [{ name: "Ada" }] } };
    server.answers = [refuse(LIMITED)];
    expect(await assign()).toBe("failed");
    expect(server.sent).toHaveLength(2);
  });

  it("reads the profile after a 503: stored, not stored, or not known", async () => {
    server.answers = [() => (store(), refuse("{}", 503)())];
    expect(await assign()).toBe("assigned");
    server.active = { ...server.active!, id: "before", timestamp: 1, metadata: { avatars: [{ name: "Ada" }] } };
    server.answers = [refuse("{}", 503)];
    expect(await assign()).toBe("failed");
    server.answers = [() => ((server.onRead = () => { throw new Error("offline"); }), refuse("{}", 503)())];
    expect(await assign()).toBe("unconfirmed");
    expect(server.sent).toHaveLength(3);
  });

  it("reads the profile after an answer that was lost, and sends nothing more", async () => {
    server.answers = [() => (store(), Promise.reject(new Error("timeout")))];
    expect(await assign()).toBe("assigned");
    server.active = { ...server.active!, id: "before", timestamp: 1, metadata: { avatars: [{ name: "Ada" }] } };
    server.answers = [() => Promise.reject(new Error("timeout"))];
    expect(await assign()).toBe("unconfirmed");
    expect(server.sent).toHaveLength(2);
  });

  it("says it's unconfirmed when what is active then isn't what was sent", async () => {
    server.answers = [
      () => {
        store();
        server.active = { ...server.active!, id: "other", metadata: { avatars: [{ ...server.active!.metadata.avatars[0], description: "another" }] } };
        return Response.json({});
      },
    ];
    expect(await assign()).toBe("unconfirmed");
    expect(server.sent).toHaveLength(1);
  });

  it.each([
    ["the active profile is further ahead of the clock than the server takes", () => void (server.active!.timestamp = SERVER_NOW + 3_600_000), 0],
    ["the server keeps answering that there is a newer one", () => void (server.answers = [refuse(NEWER), refuse(NEWER), refuse(NEWER)]), 2],
  ])("stops after one more round when %s", async (_, arrange, sends) => {
    arrange();
    expect(await assign()).toBe("failed");
    expect(server.sent).toHaveLength(sends);
    expect(wait).toHaveBeenCalledTimes(1);
  });
});
