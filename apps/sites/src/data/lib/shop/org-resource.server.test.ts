import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogResource, mediaResource } from "./org-resource.server";
import { mediaResponse } from "./org-media.server";
import { servePreview } from "./org-transport.server";

const address = "0xf73dc902cb44ead6e4447bc691c921573f357b93";
const urn = "urn:decentraland:matic:collections-v2:" + address + ":0";
const cid = "bafkreieqj6rmsboh3cjuihq3pbkz2zecuzpsmewuvyqzddjjll26vrxg34";
const thumb = "bafkreig7jgxh2oapm3exndtiwtwj2mynomjnfmwfyiempfhy5t7t7lneiy";
const glb = "bafybeigahsfjtpbgqff2gbno24kji6ljc2o6pazg25tby2um2p4vh74ksy";
const path = "/api/shop-catalog?catalog=org&op=items";
const base = "/api/shop-catalog-media/org/" + address + "/0/" + cid;
const request = (url: string) => new Request("https://shop.example" + url, { headers: { cookie: "private", authorization: "private" } });
const entity = {
  id: cid, type: "emote", pointers: [urn],
  content: [{ hash: thumb, file: "thumbnail.png" }, { hash: glb, file: "a.glb" }],
  metadata: { thumbnail: "thumbnail.png", emoteDataADR74: { category: "fun", representations: [{ bodyShapes: [], mainFile: "a.glb", contents: ["a.glb"] }] } },
};
const row = { contractAddress: address, itemId: "0", name: "Winter Tornado", category: "emote", priceCredits: 5 };
const catalog = vi.hoisted(() => vi.fn());
vi.mock("./org-catalog.server", () => ({ readOrgCatalog: catalog }));
vi.mock("../feature-flags.server", () => ({ dappsFlagsAnswer: async () => ({ flags: { "dapps-shop-marketplace-features": true }, variants: {} }) }));

describe("org preview boundaries", () => {
  let allowed = true;
  let fetcher: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    allowed = true;
    vi.stubEnv("SHOP_ORG_CATALOG_ENABLED", "true");
    vi.stubEnv("CATALYST_URL", "http://node.example");
    catalog.mockResolvedValue({ rows: [row], page: 1, pageCount: 1, hasNext: false, partial: false });
    fetcher = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.credentials).toBe("omit");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).has("cookie")).toBe(false);
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      if (url === "https://peer.decentraland.org/content/entities/active") return Response.json([entity]);
      if (url === "http://node.example/internal/shop/catalog-preview-policy") {
        expect(JSON.parse(String(init.body)).items).toEqual([{ urn, entityId: cid, hashes: [thumb, glb] }]);
        return Response.json({ allowed: [allowed] });
      }
      if (url === "https://peer.decentraland.org/content/contents/" + thumb) {
        return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
      }
      throw new Error("Unexpected request " + url);
    });
    vi.stubGlobal("fetch", fetcher);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it("does no work for ordinary, ambiguous, disabled or arbitrary requests", async () => {
    for (const suffix of ["?op=items", "?op=items&catalog=org&catalog=org", "?op=items&catalog=org&url=https://external.example"]) {
      expect((await catalogResource(request("/api/shop-catalog" + suffix))).status).toBe(400);
    }
    expect((await mediaResource(request("/api/shop-catalog-media/org/unknown"))).status).toBe(400);
    vi.stubEnv("SHOP_ORG_CATALOG_ENABLED", "");
    expect((await catalogResource(request(path))).status).toBe(404);
    expect((await mediaResource(request(base + "/thumbnail"))).status).toBe(404);
    expect(catalog).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("permits a remote-only item without reading local inventory or disclosing its files", async () => {
    const response = await catalogResource(request("/api/shop-catalog?catalog=org&op=item&contractAddress=" + address + "&itemId=0"));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.rows[0]).toMatchObject({ ...row, image: base + "/thumbnail", preview: true });
    expect(JSON.stringify(data)).not.toContain(glb);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("checks policy again before reading bytes even if a preview was previously allowed", async () => {
    const response = await mediaResource(request(base + "/thumbnail"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toContain("no-store");
    allowed = false;
    expect((await mediaResource(request(base + "/thumbnail"))).status).toBe(404);
    expect(fetcher.mock.calls.filter(([url]) => url.includes("/content/contents/"))).toHaveLength(1);
    expect(await (await catalogResource(request(path))).json()).toMatchObject({ rows: [] });
  });

  it("hides a mismatched entity and reports policy outages separately from empty pages", async () => {
    fetcher.mockResolvedValueOnce(Response.json([{ ...entity, pointers: [urn + "1"] }]));
    expect((await catalogResource(request(path))).status).toBe(502);
    fetcher.mockResolvedValueOnce(Response.json([entity])).mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await catalogResource(request(path))).status).toBe(503);
  });

  it("rejects a 200 HTML response instead of treating it as a catalogue", async () => {
    fetcher.mockResolvedValueOnce(new Response("<html>unavailable</html>"));
    expect((await catalogResource(request(path))).status).toBe(502);
  });

  it("refuses cross-site use, arbitrary paths and oversized bodies before going upstream", async () => {
    const remote = new Request(request(path), { headers: { "sec-fetch-site": "cross-site" } });
    expect((await catalogResource(remote)).status).toBe(403);
    for (const suffix of ["/thumbnail?url=other", "/content/contents/anything", "/lambdas/profiles"]) {
      expect((await mediaResource(request(base + suffix))).status).toBe(400);
    }
    const lookup = request(base + "/content/entities/active");
    expect((await mediaResource(lookup)).status).toBe(405);
    const large = new Request(lookup, { method: "POST", body: " ".repeat(4100) });
    expect((await mediaResource(large)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a direct link to an unlisted item or estate before fetching any file", async () => {
    catalog.mockResolvedValue({ rows: [], page: 1, pageCount: 1, hasNext: false, partial: false });
    expect((await mediaResource(request(base.replace("/0/", "/2/") + "/thumbnail"))).status).toBe(404);
    expect((await mediaResource(request("/api/shop-catalog-media/org/estates/989"))).status).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("limits file and pointer reads to the approved outfit, even on a warm lookup", async () => {
    const lookup = (pointer: string) => mediaResource(new Request(request(base + "/content/entities/active"), {
      method: "POST", body: JSON.stringify({ pointers: [pointer] }),
    }));
    fetcher.mockResolvedValueOnce(Response.json([entity])).mockResolvedValueOnce(Response.json([]));
    expect((await lookup(urn)).status).toBe(200);
    expect((await lookup(urn + "1")).status).toBe(404);
    expect((await mediaResource(request(base + "/content/contents/" + cid))).status).toBe(404);
    allowed = false;
    expect((await lookup(urn)).status).toBe(404);
    expect(fetcher.mock.calls.some(([url]) => url.includes("/content/contents/"))).toBe(false);
  });

  it("does not follow redirects, oversized data or malformed policy responses", async () => {
    fetcher.mockResolvedValueOnce(Response.redirect("https://example.org/"));
    expect((await catalogResource(request(path))).status).toBe(502);
    fetcher.mockResolvedValueOnce(new Response("[]", { headers: { "content-type": "application/json", "content-length": "2000000" } }));
    expect((await catalogResource(request(path))).status).toBe(502);
    fetcher.mockResolvedValueOnce(Response.json([entity])).mockResolvedValueOnce(Response.json({ allowed: [1] }));
    expect((await catalogResource(request(path))).status).toBe(503);
  });

  it("keeps the origin failure distinct from a missing item, then recovers without a mirror", async () => {
    fetcher.mockRejectedValueOnce(new TypeError("offline"));
    expect((await catalogResource(request(path))).status).toBe(502);
    fetcher.mockResolvedValueOnce(Response.json([]));
    expect(await (await catalogResource(request(path))).json()).toMatchObject({ rows: [], partial: true });
    expect(await (await catalogResource(request(path))).json()).toMatchObject({ rows: [row] });
  });

  it("bounds concurrent listing reads and releases the slots after completion", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    catalog.mockImplementation(async () => {
      await blocked;
      return { rows: [], page: 1, pageCount: 1, hasNext: false, partial: false };
    });
    const active = Array.from({ length: 24 }, () => catalogResource(request(path)));
    try {
      expect((await catalogResource(request(path))).status).toBe(429);
      expect(catalog).toHaveBeenCalledTimes(8);
    } finally {
      release();
      await Promise.all(active);
    }
    expect((await catalogResource(request(path))).status).toBe(200);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("queues three grids fairly, drops cancelled waiters and limits concurrent media reads", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const seen: number[] = [];
    const read = (id: number, signal?: AbortSignal) =>
      servePreview(new Request(request(base + "/thumbnail"), { signal }), true, async () => {
        seen.push(id);
        await blocked;
        return new Response();
      });
    const controller = new AbortController();
    const batch = Array.from({ length: 144 }, (_, i) => read(i, i === 57 ? controller.signal : undefined));
    try {
      const full = await read(144);
      expect(full.status).toBe(429);
      expect(full.headers.get("retry-after")).toBe("1");
      expect(seen).toHaveLength(24);
      expect((await catalogResource(request(path))).status).toBe(200);
      controller.abort();
      expect((await batch[57])?.status).toBe(504);
      batch.push(read(145));
    } finally {
      release();
    }
    const replies = await Promise.all(batch);
    expect(replies.filter((r) => r.ok)).toHaveLength(144);
    expect(seen).toEqual([...Array.from({ length: 144 }, (_, i) => i).filter((i) => i !== 57), 145]);
    expect((await read(146)).status).toBe(200);
  });

  it("only reads map bytes after matching a live listing to the requested coordinates", async () => {
    const map = "/api/shop-catalog-media/org/parcels/2/-1";
    const land = { category: "parcel", x: 2, y: -1, saleEndsAt: Date.now() + 60_000 };
    catalog.mockResolvedValue({ rows: [land] });
    fetcher.mockResolvedValueOnce(new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])));
    expect((await mediaResource(request(map))).status).toBe(200);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://api.decentraland.org/v1/parcels/2/-1/map.png");
    expect((await mediaResource(request(map.replace("2/-1", "3/-1")))).status).toBe(404);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

function glbBytes(doc: unknown) {
  const content = new TextEncoder().encode(JSON.stringify(doc));
  const bytes = new Uint8Array(20 + content.length);
  const view = new DataView(bytes.buffer);
  [0x46546c67, 2, bytes.length, content.length, 0x4e4f534a].forEach((value, i) => view.setUint32(i * 4, value, true));
  bytes.set(content, 20);
  return bytes;
}

describe("model file boundaries", () => {
  const wearable = { ...entity, type: "wearable" as const, pointers: [urn] as [string] };

  it("allows embedded images and wearable textures from the same manifest", () => {
    expect(mediaResponse(glbBytes({ images: [{ bufferView: 0 }] }), "emote.glb").status).toBe(200);
    const model = glbBytes({ images: [{ uri: "thumbnail.png" }] });
    expect(mediaResponse(model, "model.glb", wearable).status).toBe(200);
    expect(() => mediaResponse(model, "emote.glb")).toThrow();
  });

  it.each(["../thumbnail.png", "https://example.org/thumbnail.png", "other.png", "data:text/html,hello"])(
    "blocks external or undeclared model references to %s", (uri) => {
      expect(() => mediaResponse(glbBytes({ images: [{ uri }] }), "model.glb", wearable)).toThrow();
      expect(() => mediaResponse(glbBytes({ buffers: [{ uri }] }), "model.glb", wearable)).toThrow();
    },
  );

  it("refuses a mismatched file type or truncated model", () => {
    expect(() => mediaResponse(glbBytes({}), "foo.png")).toThrow();
    expect(() => mediaResponse(glbBytes({}).slice(0, -1), "model.glb")).toThrow();
  });
});
