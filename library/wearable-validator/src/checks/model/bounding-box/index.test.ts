import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { manifest, validate, type CheckResult } from "../../../index.js";
import { AVATAR_BONE_NAMES } from "../../../manifest/index.js";
import { found, status } from "#test/helpers/findings.js";
import type { SyntheticOptions } from "#test/helpers/synthetic.js";
import { wearableZip } from "#test/helpers/wearable-zip.js";

describe("bounding-box (M-08)", () => {
  it("errors when the model exceeds the max dimensions", async () => {
    const zip = await wearableZip({ scale: 3 }); // 3 m > 2.42 m
    const result = await validate(zip, { checks: ["bounding-box"] });
    const findings = found(result, "bounding-box");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, "error");
    assert.equal(status(result, "bounding-box"), "failed");
  });

  describe("when the positions are quantized", () => {
    const measure = async (options: SyntheticOptions): Promise<CheckResult> =>
      (await validate(await wearableZip({ quantizedPositions: "normalized", ...options }), { checks: ["bounding-box"] })).checks[0];

    it("measures a mesh without a skin by the scale on its node", async () => {
      const fits = await measure({ skinned: false });
      assert.equal(fits.status, "passed");
      assert.match(fits.measured ?? "", /^1 × 1 × 0\.1\d* m$/);
      const large = await measure({ skinned: false, nodeScale: 3 });
      assert.equal(large.status, "failed");
      assert.match(large.measured ?? "", /^3 × 3 × 0\.3\d* m$/);
    });

    it("measures a skinned mesh by the scale in its inverse bind matrices", async () => {
      const large = await measure({ scale: 3 });
      assert.equal(large.status, "failed");
      assert.match(large.measured ?? "", /^3 × 3 × 0\.1\d* m$/);
      const small = await measure({ standing: true, scale: 0.12, offset: [0, 1.5, 0] });
      assert.equal(small.status, "passed");
      assert.match(small.measured ?? "", /^0\.12\d* × 0\.1[12]\d* × 0\.1\d* m$/);
    });

    it("measures integers that are not normalized the same way", async () => {
      assert.match((await measure({ quantizedPositions: "integers" })).measured ?? "", /^1 × 1 × 0\.1\d* m$/);
      assert.match((await measure({ quantizedPositions: "integers", skinned: false })).measured ?? "", /^1 × 1 × 0\.1\d* m$/);
    });

    it("leaves out the node of a skinned mesh, which glTF ignores", async () => {
      assert.match((await measure({ nodeScale: 3 })).measured ?? "", /^1 × 1 × 0\.1\d* m$/);
    });

    it("places a vertex by the scale and the weight of each of its joints", async () => {
      const result = await measure({ boneScale: { [AVATAR_BONE_NAMES[0]]: 5 }, skinData: { joints: [0, 1, 0, 0], weights: [0.5, 0.5, 0, 0] } });
      assert.match(result.measured ?? "", /^3 × 3 × 0\.3\d* m$/);
    });

    it("places a vertex without weight with the rest of the mesh", async () => {
      assert.match((await measure({ skinData: { zeroWeightVertices: 3 } })).measured ?? "", /^1 × 1 × 0\.1\d* m$/);
    });

    it("places a vertex with an infinite weight with the rest of the mesh", async () => {
      const large = await measure({ scale: 3, skinData: { weights: [Infinity, 0, 0, 0] } });
      assert.equal(large.status, "failed");
      assert.match(large.measured ?? "", /^3 × 3 × 0\.1\d* m$/);
    });

    it("counts vertices that several primitives draw once", async () => {
      const extraMaterials = Math.ceil(manifest.skinDeformation.maxVertices / 4500);
      assert.match((await measure({ triangles: 1500, extraMaterials })).measured ?? "", /^1 × 1 × 0\.1\d* m$/);
    });

    it("errors on more skinned vertices than it measures", async () => {
      const triangles = Math.ceil(manifest.skinDeformation.maxVertices / 3) + 1;
      const result = await validate(await wearableZip({ quantizedPositions: "normalized", triangles }), { checks: ["bounding-box"] });
      assert.equal(status(result, "bounding-box"), "failed");
      assert.match(found(result, "bounding-box")[0].message, /too many to measure/);
    });
  });

  it("passes a model that fits", async () => {
    const result = await validate(await wearableZip(), { checks: ["bounding-box"] });
    assert.equal(status(result, "bounding-box"), "passed");
  });
});
