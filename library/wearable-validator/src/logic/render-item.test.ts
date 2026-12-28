import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { contentHash } from "./content-hash.js";
import { renderedItem } from "./render-item.js";
import type { RenderInput } from "../types.js";

const MALE = "urn:decentraland:off-chain:base-avatars:BaseMale";
const FEMALE = "urn:decentraland:off-chain:base-avatars:BaseFemale";
const bytes = new Uint8Array([1, 2, 3]);

const wearable = (item: RenderInput["item"], content?: RenderInput["content"]): RenderInput => ({
  files: new Map([["a.glb", bytes], ["tex.png", new Uint8Array([9])]]),
  item: { representations: [{ bodyShapes: [MALE], mainFile: "a.glb", contents: ["a.glb", "tex.png"], overrideHides: ["hat"] }], ...item },
  itemType: "wearable",
  category: "upper_body",
  content
});

describe("renderedItem", () => {
  it("keeps the data block and puts back what the normalized item owns", async () => {
    const { data } = await renderedItem(wearable({
      hides: ["feet"],
      removesDefaultHiding: ["hands"],
      data: { category: "hat", hides: [], replaces: ["x"], removesDefaultHiding: "hands", outlineCompatible: false, extra: { a: 1 } }
    }));
    assert.deepEqual(data, {
      category: "upper_body",
      hides: ["feet"],
      replaces: [],
      removesDefaultHiding: ["hands"],
      outlineCompatible: false,
      extra: { a: 1 },
      representations: [{ bodyShapes: [MALE], mainFile: "a.glb", contents: ["a.glb", "tex.png"], overrideHides: ["hat"], overrideReplaces: [] }]
    });
  });

  it("drops a raw removesDefaultHiding the normalized item does not hold, as the checks read none", async () => {
    const { data } = await renderedItem(wearable({ data: { removesDefaultHiding: "hands" } }));
    assert.equal("removesDefaultHiding" in data, false);
  });

  it("hashes each distinct main file once: the published hash, else its CIDv1, never a malformed one", async () => {
    const two = wearable({ representations: [
      { bodyShapes: [MALE], mainFile: "a.glb", contents: ["a.glb"] },
      { bodyShapes: [FEMALE], mainFile: "a.glb", contents: ["a.glb"] }
    ] });
    assert.deepEqual((await renderedItem(two)).hashes, { "a.glb": await contentHash(bytes, 1) });
    assert.deepEqual((await renderedItem({ ...two, content: [{ file: "a.glb", hash: "bafkreipublished" }] })).hashes, { "a.glb": "bafkreipublished" });
    assert.deepEqual((await renderedItem({ ...two, content: [{ file: "a.glb", hash: "../a b" }] })).hashes, {});
  });

  it("gives an emote its normalized loop and no hashes", async () => {
    const emote: RenderInput = { ...wearable({ loop: true, data: { loop: "yes", startAnimation: { loop: true } } }), itemType: "emote", category: "dance" };
    const { data, hashes } = await renderedItem(emote);
    assert.equal(data.loop, true);
    assert.deepEqual(data.startAnimation, { loop: true });
    assert.equal("hides" in data, false);
    assert.deepEqual(hashes, {});
  });
});
