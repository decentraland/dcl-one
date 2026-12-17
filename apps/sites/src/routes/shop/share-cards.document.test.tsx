// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testRequestHandler } from "@/core/lib/server-build.test-helper";

import * as entry from "../entry.server";
import * as root from "../root";
import * as shop from "../routes/shop";
import * as outfit from "../routes/shop.items_.outfits.$id";
import * as list from "../routes/shop.my-favorites_.$listId";

const OUTFIT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LIST = "0f0e0d0c-0b0a-4908-8706-050403020100";
const HASH = "6".repeat(64);
const OUTFIT_NAME = "Night Garden";
const LIST_NAME = "Summer fits";
const LIST_DESCRIPTION = "Light and bright.";

/** The pipeline the Sites server runs (`createRequestHandler`) over the real entry, root, Shop layout and the two pages. */
const handler = testRequestHandler(entry, [
  { id: "root", path: "", module: root },
  { id: "routes/shop", parentId: "root", path: "shop", module: shop, loader: false },
  { id: "routes/shop.items_.outfits.$id", parentId: "routes/shop", path: "items/outfits/:id", module: outfit, clientLoader: true },
  { id: "routes/shop.my-favorites_.$listId", parentId: "routes/shop", path: "my-favorites/:listId", module: list, clientLoader: true },
]);

type Answers = { outfit?: object; list?: { status?: number; body: object } };

/** A node that answers the flags, and the outfit and the list as given: a missing one is the node's 404. */
function node(answers: Answers) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    if (pathname.endsWith("/dapps.json")) return Response.json({ flags: {} });
    if (pathname === `/shop-api/v1/outfits/${OUTFIT}` && answers.outfit) return Response.json({ outfit: answers.outfit });
    if (pathname === `/shop-api/v1/lists/${LIST}` && answers.list) return Response.json(answers.list.body, { status: answers.list.status ?? 200 });
    return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  });
}

/** What a link-preview crawler is sent: the document of a signed-out request that runs no script. */
async function crawl(path: string): Promise<{ status: number; head: string; body: string }> {
  const response = await handler(new Request(`https://dcl.test${path}`, { headers: { accept: "text/html", "user-agent": "Twitterbot/1.0" } }));
  const body = await response.text();
  return { status: response.status, head: body.slice(0, body.indexOf("</head>")), body };
}

const meta = (head: string, key: string) =>
  [...head.matchAll(/<meta\s[^>]*>/g)].map(([tag]) => tag).filter((tag) => tag.includes(`"${key}"`)).map((tag) => /content="([^"]*)"/.exec(tag)?.[1]);

const publishedOutfit = { id: OUTFIT, name: OUTFIT_NAME, items: [{ contractAddress: "0x1", itemId: "0" }, { contractAddress: "0x1", itemId: "1" }], thumbnailHash: HASH, published: true };
const publicList = { ok: true, data: { id: LIST, name: LIST_NAME, description: LIST_DESCRIPTION, userAddress: "0x3333333333333333333333333333333333333333", createdAt: 1, updatedAt: 2, isPrivate: false, previewOfItemIds: [], itemsCount: 2 } };

beforeEach(() => {
  vi.stubEnv("CATALYST_URL", "http://node.test");
  vi.stubEnv("PUBLIC_CATALYST_URL", "https://dcl.test");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("when a crawler asks for a published outfit's page", () => {
  it("should send its name, item count and picture in the document's head", async () => {
    node({ outfit: publishedOutfit });
    const { status, head } = await crawl(`/shop/items/outfits/${OUTFIT}`);
    expect(status).toBe(200);
    expect(head).toContain(`<title>${OUTFIT_NAME} | Decentraland Shop</title>`);
    expect(meta(head, "og:title")).toEqual([`${OUTFIT_NAME} | Decentraland Shop`]);
    expect(meta(head, "og:description")).toEqual([`${OUTFIT_NAME}, an outfit of 2 items in the Decentraland Shop.`]);
    expect(meta(head, "og:image")).toEqual([`https://dcl.test/shop-api/v1/outfits/thumbnails/${HASH}`]);
    expect(meta(head, "og:image:alt")).toEqual([OUTFIT_NAME]);
    expect(meta(head, "twitter:card")).toEqual(["summary"]);
    expect(meta(head, "og:url")).toEqual([`https://dcl.test/shop/items/outfits/${OUTFIT}`]);
  });

  describe("and the outfit is unpublished before the next request", () => {
    it("should send a document that carries neither its name nor its picture anywhere", async () => {
      node({ outfit: publishedOutfit });
      expect((await crawl(`/shop/items/outfits/${OUTFIT}`)).head).toContain(OUTFIT_NAME);
      node({});
      const { status, head, body } = await crawl(`/shop/items/outfits/${OUTFIT}`);
      expect(status).toBe(200);
      expect(meta(head, "og:title")).toEqual(["Outfit | Decentraland Shop"]);
      expect(body).not.toContain(OUTFIT_NAME);
      expect(body).not.toContain(HASH);
    });
  });
});

describe("when a crawler asks for a public favorites list's page", () => {
  it("should send its name and description, out of the index, with no address of its own", async () => {
    node({ list: { body: publicList } });
    const { status, head } = await crawl(`/shop/my-favorites/${LIST}`);
    expect(status).toBe(200);
    expect(meta(head, "og:title")).toEqual([`${LIST_NAME} | Decentraland Shop`]);
    expect(meta(head, "og:description")).toEqual([LIST_DESCRIPTION]);
    expect(meta(head, "robots")).toEqual(["noindex"]);
    expect(meta(head, "og:url")).toEqual([]);
  });

  describe("and the list is made private before the next request", () => {
    it("should send a document that carries neither its name nor its description anywhere", async () => {
      node({ list: { body: publicList } });
      expect((await crawl(`/shop/my-favorites/${LIST}`)).head).toContain(LIST_NAME);
      for (const hidden of [{ status: 404, body: { ok: false, message: "The list was not found." } }, { body: { ok: true, data: { ...publicList.data, isPrivate: true } } }]) {
        node({ list: hidden });
        const { status, head, body } = await crawl(`/shop/my-favorites/${LIST}`);
        expect(status).toBe(200);
        expect(meta(head, "og:title")).toEqual(["Favorites list | Decentraland Shop"]);
        expect(body).not.toContain(LIST_NAME);
        expect(body).not.toContain(LIST_DESCRIPTION);
      }
    });
  });
});
