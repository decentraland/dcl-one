import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouterContextProvider } from "react-router";

import { communityKeys } from "@/data/lib/community/queries";

import { communityLoader, type CommunityLoaderData } from "./community-loader.server";
import { THUMBNAIL_PROBE_MS } from "./community-thumbnail.server";

const ID = "e99471aa-31c4-4952-abf6-99905445f43b";
const OWNER = "0xbcac4dafb7e215f2f6cb3312af6d5e4f9d9e7eda";

const community = (privacy: "public" | "private") => ({
  data: {
    id: ID,
    name: "Decentraland Foundation",
    description: "Official updates.",
    ownerAddress: OWNER,
    ownerName: "DCLOfficial",
    privacy,
    active: true,
    membersCount: 2,
  },
});
const members = {
  data: {
    results: [
      { communityId: ID, memberAddress: OWNER, role: "owner", name: "DCLOfficial", profilePictureUrl: "", hasClaimedName: true, joinedAt: "", friendshipStatus: 7 },
    ],
    total: 1,
    page: 1,
    pages: 1,
    limit: 10,
  },
};
const events = { ok: true, data: { events: [], total: 0 } };

type Reply = { status: number; body?: unknown } | Error | ((init?: RequestInit) => Response | Promise<Response>);
type Thrown = { init?: { status?: number }; data?: unknown };
type Outcome = { ok: true; data: CommunityLoaderData } | { ok: false; thrown: Thrown };

let routes: { match: RegExp; reply: Reply }[];
let calls: string[];
let inits: Map<string, RequestInit | undefined>;

const THUMBNAIL = /\/social-api\/social\/communities\/[^/]+\/raw-thumbnail\.png$/;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48]);
const text = (value: string) => new Uint8Array(new TextEncoder().encode(value));
const image = (bytes: Uint8Array<ArrayBuffer> = PNG, type = "image/png", status = 200) => () =>
  new Response(bytes, { status, headers: { "content-type": type } });
const chunks = (...parts: Uint8Array<ArrayBuffer>[]) => () =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
    { headers: { "content-type": "image/webp" } },
  );
const thumbnailCalls = () => calls.filter((url) => THUMBNAIL.test(url));

const reply = (match: RegExp, r: Reply) => routes.push({ match, reply: r });

async function run(id: string): Promise<Outcome> {
  try {
    const result = (await communityLoader(new Request(`http://localhost/social/communities/${id}`), new RouterContextProvider(), {
      id,
    })) as unknown as { data: CommunityLoaderData };
    return { ok: true as const, data: result.data };
  } catch (thrown) {
    return { ok: false as const, thrown: thrown as Thrown };
  }
}

/** The loaded data, failing the test when the loader threw instead. */
function loaded(result: Outcome): CommunityLoaderData {
  if (!result.ok) throw new Error("expected the loader to resolve");
  return result.data;
}

/** What the loader threw, failing the test when it resolved instead. */
function failure(result: Outcome): Thrown {
  if (result.ok) throw new Error("expected the loader to throw");
  return result.thrown;
}

const keys = (data: CommunityLoaderData) => data.dehydratedState.queries.map((q) => JSON.stringify(q.queryKey));

describe("communityLoader", () => {
  let result: Outcome;

  beforeEach(() => {
    calls = [];
    inits = new Map();
    routes = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        inits.set(url, init);
        const route = routes.find((r) => r.match.test(url));
        if (!route) return new Response("not mocked", { status: 500 });
        if (route.reply instanceof Error) throw route.reply;
        if (typeof route.reply === "function") return route.reply(init);
        return new Response(JSON.stringify(route.reply.body ?? {}), { status: route.reply.status });
      }),
    );
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
  });

  describe("when the community is public", () => {
    beforeEach(async () => {
      reply(/\/v1\/communities\/[^/?]+\/members/, { status: 200, body: members });
      reply(/\/v1\/communities\/[^/?]+$/, { status: 200, body: community("public") });
      reply(/\/events\?|\/v1\/events/, { status: 200, body: events });

      result = await run(ID);
    });

    it("should resolve", () => {
      expect(result.ok).toBe(true);
    });

    it("should title the page after the community", () => {
      expect(loaded(result).title).toBe("Decentraland Foundation");
    });

    it("should describe the page with the community's description", () => {
      expect(loaded(result).description).toBe("Official updates.");
    });

    it("should name its owner for the link-preview card", () => {
      expect(loaded(result).ownerName).toBe("DCLOfficial");
    });

    it("should leave the card's image out if the node holds none", () => {
      expect(thumbnailCalls()).toHaveLength(1);
      expect(loaded(result).image).toBeNull();
    });

    it("should dehydrate the community with its first members and events page", () => {
      expect(keys(loaded(result))).toEqual(
        expect.arrayContaining([
          JSON.stringify(communityKeys.detail(ID)),
          JSON.stringify(communityKeys.members(ID)),
          JSON.stringify(communityKeys.events(ID)),
        ]),
      );
    });

    it("should read the community's events", () => {
      expect(calls.some((url) => url.includes(`community_id=${ID}`))).toBe(true);
    });
  });

  describe("when a public community's image is asked of the node", () => {
    const publicCommunity = () => {
      reply(/\/v1\/communities\/[^/?]+\/members/, { status: 200, body: members });
      reply(/\/v1\/communities\/[^/?]+$/, { status: 200, body: community("public") });
      reply(/\/events\?|\/v1\/events/, { status: 200, body: events });
    };

    describe("and the node answers with an image", () => {
      beforeEach(async () => {
        reply(THUMBNAIL, image());
        publicCommunity();

        result = await run(ID);
      });

      it("should give the card that image, read through this site", () => {
        expect(loaded(result).image).toMatch(new RegExp(`/assets-cdn/social/communities/${ID}/raw-thumbnail\\.png$`));
      });

      it("should ask the node itself, past any cache and without following a redirect", () => {
        const [url] = thumbnailCalls();
        expect(url).toMatch(new RegExp(`/social-api/social/communities/${ID}/raw-thumbnail\\.png$`));
        expect(inits.get(url)).toMatchObject({ cache: "no-store", redirect: "manual" });
      });
    });

    describe("and COMMUNITIES_URL names another host", () => {
      beforeEach(async () => {
        vi.stubEnv("CATALYST_URL", "https://node.example.test");
        vi.stubEnv("COMMUNITIES_URL", "https://communities.example.test");
        reply(THUMBNAIL, image());
        publicCommunity();

        result = await run(ID);
      });

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("should ask the node the community was read from", () => {
        expect(calls).toContain(`https://node.example.test/v1/communities/${ID}`);
        expect(thumbnailCalls()).toEqual([`https://node.example.test/social-api/social/communities/${ID}/raw-thumbnail.png`]);
      });
    });

    describe.each([
      ["a JPEG", image(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]), "image/jpeg")],
      ["a GIF87a", image(text("GIF87a\0\0\0\0\0\0"), "image/gif")],
      ["a GIF89a", image(text("GIF89a\0\0\0\0\0\0"), "image/gif")],
      ["a WebP", image(text("RIFF\x10\0\0\0WEBPVP8 "), "image/webp")],
      ["a WebP whose signature arrives in two chunks", chunks(text("RIFF\x10\0\0\0WE"), text("BPVP8 "))],
    ])("and the node answers with %s", (_name, answer) => {
      beforeEach(async () => {
        reply(THUMBNAIL, answer);
        publicCommunity();

        result = await run(ID);
      });

      it("should give the card that image", () => {
        expect(loaded(result).image).not.toBeNull();
      });
    });

    describe.each([
      ["has no image for it", image(text("thumbnail not found"), "text/plain; charset=utf-8", 404)],
      ["answers a page instead of an image", image(text("<!DOCTYPE html><html>"), "text/html")],
      ["types as an image bytes that are not one", image(text("<!DOCTYPE html><html>"), "image/png")],
      ["sends an image without saying it is one", image(PNG, "application/octet-stream")],
      ["sends an empty body", image(new Uint8Array(), "image/png")],
      ["sends another RIFF file as an image", image(text("RIFF\x10\0\0\0WAVEfmt "), "image/webp")],
      ["answers part of the image", image(PNG, "image/png", 206)],
      ["fails", image(PNG, "image/png", 500)],
      ["redirects elsewhere", image(PNG, "image/png", 302)],
    ])("and the node %s", (_name, answer) => {
      beforeEach(async () => {
        reply(THUMBNAIL, answer);
        publicCommunity();

        result = await run(ID);
      });

      it("should keep the shared image and still load the page", () => {
        expect(loaded(result).image).toBeNull();
        expect(loaded(result).title).toBe("Decentraland Foundation");
      });
    });

    describe("and the request to the node throws", () => {
      beforeEach(async () => {
        reply(THUMBNAIL, new Error("socket hang up"));
        publicCommunity();

        result = await run(ID);
      });

      it("should keep the shared image and still load the page", () => {
        expect(loaded(result).image).toBeNull();
      });
    });

    describe("and the node does not answer in time", () => {
      let aborted: boolean | undefined;

      beforeEach(async () => {
        vi.useFakeTimers();
        // Like fetch, the stub settles only when its signal aborts: the probe's deadline ends the wait.
        reply(
          THUMBNAIL,
          (init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
            }),
        );
        publicCommunity();

        const pending = run(ID);
        await vi.advanceTimersByTimeAsync(THUMBNAIL_PROBE_MS - 1);
        aborted = inits.get(thumbnailCalls()[0])?.signal?.aborted;
        await vi.advanceTimersByTimeAsync(2);
        result = await pending;
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("should wait for the node up to the deadline and no longer", () => {
        expect(aborted).toBe(false);
        expect(inits.get(thumbnailCalls()[0])?.signal?.aborted).toBe(true);
      });

      it("should keep the shared image and still load the page", () => {
        expect(thumbnailCalls()).toHaveLength(1);
        expect(loaded(result).image).toBeNull();
        expect(loaded(result).title).toBe("Decentraland Foundation");
      });
    });

    describe("and the node stalls after the headers", () => {
      beforeEach(async () => {
        vi.useFakeTimers();
        // Like fetch, the body fails when the request's signal aborts.
        reply(
          THUMBNAIL,
          (init) =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(PNG.slice(0, 4));
                  init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
                },
              }),
              { headers: { "content-type": "image/png" } },
            ),
        );
        publicCommunity();

        const pending = run(ID);
        await vi.advanceTimersByTimeAsync(THUMBNAIL_PROBE_MS + 1);
        result = await pending;
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("should end the wait at the deadline and keep the shared image", () => {
        expect(inits.get(thumbnailCalls()[0])?.signal?.aborted).toBe(true);
        expect(loaded(result).image).toBeNull();
        expect(loaded(result).title).toBe("Decentraland Foundation");
      });
    });

    describe("and the community has since become private", () => {
      let before: Outcome;

      beforeEach(async () => {
        reply(THUMBNAIL, image());
        publicCommunity();
        before = await run(ID);

        calls = [];
        routes = [];
        reply(THUMBNAIL, image());
        reply(/\/v1\/communities\/[^/?]+$/, { status: 200, body: community("private") });
        result = await run(ID);
      });

      it("should have shown the image while it was public", () => {
        expect(loaded(before).image).not.toBeNull();
      });

      it("should show the shared image on the next load, without asking for the image", () => {
        expect(loaded(result).image).toBeNull();
        expect(thumbnailCalls()).toEqual([]);
      });
    });

    describe("and the community has since become public", () => {
      beforeEach(async () => {
        reply(/\/v1\/communities\/[^/?]+$/, { status: 200, body: community("private") });
        await run(ID);

        routes = [];
        reply(THUMBNAIL, image());
        publicCommunity();
        result = await run(ID);
      });

      it("should show its image on the next load", () => {
        expect(loaded(result).image).not.toBeNull();
      });
    });
  });

  describe("when the social API names a private community's image", () => {
    beforeEach(async () => {
      const named = community("private");
      reply(THUMBNAIL, image());
      reply(/\/v1\/communities\/[^/?]+$/, {
        status: 200,
        body: { data: { ...named.data, thumbnailUrl: `https://assets-cdn.decentraland.org/social/communities/${ID}/raw-thumbnail.png` } },
      });

      result = await run(ID);
    });

    it("should keep the shared image and not ask for the community's", () => {
      expect(loaded(result).image).toBeNull();
      expect(thumbnailCalls()).toEqual([]);
    });
  });

  describe("when the social API answers a privacy this site does not know", () => {
    beforeEach(async () => {
      const unknown = community("public");
      reply(THUMBNAIL, image());
      reply(/\/v1\/communities\/[^/?]+$/, { status: 200, body: { data: { ...unknown.data, privacy: "unlisted" } } });

      result = await run(ID);
    });

    it("should not load the page as a public community, nor ask for its image", () => {
      expect(result.ok).toBe(false);
      expect(thumbnailCalls()).toEqual([]);
    });
  });

  describe("when the community is private", () => {
    beforeEach(async () => {
      reply(/\/v1\/communities\/[^/?]+$/, { status: 200, body: community("private") });

      result = await run(ID);
    });

    it("should resolve", () => {
      expect(result.ok).toBe(true);
    });

    it("should dehydrate only the community", () => {
      expect(keys(loaded(result))).toEqual([JSON.stringify(communityKeys.detail(ID))]);
    });

    it("should not read its members or events on the server", () => {
      expect(calls).toHaveLength(1);
    });

    // The page hides a private community's description from non-members; so does its meta.
    it("should hide its description", () => {
      expect(loaded(result).description).toBe("");
    });
  });

  describe("when the optional members and events reads fail", () => {
    beforeEach(async () => {
      reply(/\/v1\/communities\/[^/?]+\/members/, { status: 500 });
      reply(/\/v1\/communities\/[^/?]+$/, { status: 200, body: community("public") });
      reply(/\/events\?|\/v1\/events/, new Error("socket hang up"));

      result = await run(ID);
    });

    it("should still resolve", () => {
      expect(result.ok).toBe(true);
    });

    it("should dehydrate only the community", () => {
      expect(keys(loaded(result))).toEqual([JSON.stringify(communityKeys.detail(ID))]);
    });
  });

  describe("when the social API does not know the id", () => {
    beforeEach(async () => {
      reply(/\/v1\/communities\//, { status: 404, body: { error: "Not Found" } });

      result = await run(ID);
    });

    it("should throw", () => {
      expect(result.ok).toBe(false);
    });

    it("should answer 404", () => {
      expect(failure(result).init?.status).toBe(404);
    });

    it("should give not-found as the reason", () => {
      expect(failure(result).data).toEqual({ reason: "not-found" });
    });
  });

  describe("when the id is malformed", () => {
    beforeEach(async () => {
      result = await run("not-a-uuid");
    });

    it("should throw", () => {
      expect(result.ok).toBe(false);
    });

    it("should answer 404", () => {
      expect(failure(result).init?.status).toBe(404);
    });

    it("should not read the social API", () => {
      expect(calls).toEqual([]);
    });
  });

  describe("when the social API fails", () => {
    beforeEach(async () => {
      reply(/\/v1\/communities\//, { status: 502 });

      result = await run(ID);
    });

    it("should throw", () => {
      expect(result.ok).toBe(false);
    });

    it("should answer 503", () => {
      expect(failure(result).init?.status).toBe(503);
    });

    it("should give unavailable as the reason", () => {
      expect(failure(result).data).toEqual({ reason: "unavailable" });
    });
  });

  describe("when the social API is unreachable", () => {
    beforeEach(async () => {
      reply(/\/v1\/communities\//, new Error("connect ECONNREFUSED"));

      result = await run(ID);
    });

    it("should throw", () => {
      expect(result.ok).toBe(false);
    });

    it("should answer 503", () => {
      expect(failure(result).init?.status).toBe(503);
    });
  });

  describe("when the community reply does not parse", () => {
    beforeEach(async () => {
      reply(/\/v1\/communities\//, { status: 200, body: { data: { id: ID } } });

      result = await run(ID);
    });

    it("should throw", () => {
      expect(result.ok).toBe(false);
    });

    it("should answer 503", () => {
      expect(failure(result).init?.status).toBe(503);
    });
  });
});
