import { RouterContextProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommunityLoaderData } from "../lib/community-loader.server";
import { DEFAULT_SOCIAL_IMAGE } from "../lib/social-meta";
import { loader, meta } from "./social_.communities.$id";

const ID = "e99471aa-31c4-4952-abf6-99905445f43b";
const matches = [{ id: "root", loaderData: { publicPageBase: "https://dcl.test" } }];

type Tags = ReturnType<typeof meta>;
const content = (tags: Tags, key: string) =>
  (tags ?? [])
    .filter((t) => ("property" in t && t.property === key) || ("name" in t && t.name === key))
    .map((t) => (t as { content: string }).content);

const card = (over: Partial<CommunityLoaderData> | null, error?: unknown) =>
  meta({
    loaderData: over && ({ title: "Decentraland Foundation", description: "", ownerName: null, image: null, ...over } as CommunityLoaderData),
    error,
    params: { id: ID },
    matches,
  } as never);

describe("a community's link-preview card", () => {
  it("names the community, describes it and shows its image, canonical to the community", () => {
    const tags = card({ description: "Official\n\nupdates.", image: "/assets-cdn/social/communities/" + ID + "/raw-thumbnail.png" });
    expect(tags[0]).toEqual({ title: "Decentraland Foundation | Decentraland" });
    expect(content(tags, "og:title")).toEqual(["Decentraland Foundation | Decentraland"]);
    expect(content(tags, "description")).toEqual(["Official updates."]);
    expect(content(tags, "og:image")).toEqual([`https://dcl.test/assets-cdn/social/communities/${ID}/raw-thumbnail.png`]);
    expect(content(tags, "twitter:image")).toEqual([`https://dcl.test/assets-cdn/social/communities/${ID}/raw-thumbnail.png`]);
    expect(content(tags, "twitter:card")).toEqual(["summary"]);
    expect(content(tags, "og:type")).toEqual(["website"]);
    expect(content(tags, "og:url")).toEqual([`https://dcl.test/social/communities/${ID}`]);
    expect(tags).toContainEqual({ tagName: "link", rel: "canonical", href: `https://dcl.test/social/communities/${ID}` });
  });

  it("without a description, is described by its owner, else invites to join; without an image shows the shared one", () => {
    const owned = card({ ownerName: "DCLOfficial" });
    expect(content(owned, "description")).toEqual(["A Decentraland community by DCLOfficial."]);
    expect(content(owned, "og:image")).toEqual([DEFAULT_SOCIAL_IMAGE]);
    expect(content(owned, "twitter:card")).toEqual(["summary_large_image"]);
    expect(content(card({}), "description")).toEqual(["Join this Decentraland community."]);
  });

  it("a community that does not exist is a missing page", () => {
    const tags = card(null, { status: 404, statusText: "", internal: false, data: { reason: "not-found" } });
    expect(tags[0]).toEqual({ title: "Page not found | Decentraland" });
    expect(content(tags, "robots")).toEqual(["noindex"]);
    expect(content(tags, "og:title")).toEqual([]);
  });

  it("a community that could not be read here is the generic communities card", () => {
    const tags = card(null, { status: 503, statusText: "", internal: false, data: { reason: "unavailable" } });
    expect(tags[0]).toEqual({ title: "Communities in Decentraland | Decentraland" });
    expect(content(tags, "description")).toEqual(["Connect with players, join voice chats, and discover what the Decentraland community is up to."]);
    expect(content(tags, "og:url")).toEqual([`https://dcl.test/social/communities/${ID}`]);
  });
});

describe("the card of the document a crawler reads", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const record = (privacy: string) => ({
    data: { id: ID, name: "Decentraland Foundation", description: "Official updates.", ownerAddress: "0x1", ownerName: "DCLOfficial", privacy, active: true, membersCount: 2 },
  });

  /** The head tags of the first document: the route's loader, then its meta, as the server runs them. */
  async function documentCard(privacy: string, thumbnail: () => Response) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (/raw-thumbnail\.png$/.test(url)) return thumbnail();
        if (/\/v1\/communities\/[^/?]+$/.test(url)) return new Response(JSON.stringify(record(privacy)));
        return new Response("{}", { status: 500 });
      }),
    );
    const request = new Request(`http://localhost/social/communities/${ID}`);
    const result = (await loader({ request, context: new RouterContextProvider(), params: { id: ID } } as never)) as unknown as {
      data: CommunityLoaderData;
    };
    return meta({ loaderData: result.data, params: { id: ID }, matches } as never);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a public community's image as a small card when the node holds one", async () => {
    const tags = await documentCard("public", () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    expect(content(tags, "og:image")).toEqual([`https://dcl.test/assets-cdn/social/communities/${ID}/raw-thumbnail.png`]);
    expect(content(tags, "twitter:card")).toEqual(["summary"]);
  });

  it("shows the shared image as a large card when the node holds none", async () => {
    const tags = await documentCard("public", () => new Response("thumbnail not found", { status: 404 }));
    expect(content(tags, "og:image")).toEqual([DEFAULT_SOCIAL_IMAGE]);
    expect(content(tags, "twitter:card")).toEqual(["summary_large_image"]);
  });

  // Defensive: today the node answers 404 for a private community to a signed-out request, which has no card.
  it("shows the shared image for a private community even if the node holds its image", async () => {
    const tags = await documentCard("private", () => new Response(PNG, { headers: { "content-type": "image/png" } }));
    expect(content(tags, "og:image")).toEqual([DEFAULT_SOCIAL_IMAGE]);
    expect(content(tags, "og:description")).toEqual(["A Decentraland community by DCLOfficial."]);
  });
});
