import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { manifest } from "../../../index.js";
import { of, runChecks } from "#test/helpers/emote.js";
import type { SyntheticOptions } from "#test/helpers/synthetic.js";

/** The file keeps the avatar's body, which the Explorer hides by its name. */
const runProps = (options: SyntheticOptions) => runChecks({ meshName: "Avatar_BaseMesh", ...options }, ["props"]);

describe("props (E-07)", () => {
  it("is inapplicable without a prop", async () => {
    const result = await runProps({ animation: { name: "Wave_Avatar", seconds: 2 } });
    assert.equal(result.checks.length, 0);
  });

  it("holds a prop to every budget whatever its armature is named", async () => {
    const over = { triangles: 4000, materials: 3, texturedMaterials: 3, bones: manifest.emote.propMaxBones + 1 };
    const result = await runProps({ prop: { armatureName: "Chair", ...over } });
    const measured = of(result, "props").map((f) => [f.data?.metric, f.measured]);
    assert.deepEqual(measured, [["triangles", 12000], ["materials", 3], ["textures", 3], ["bones", over.bones]]);
  });

  it("counts a mesh without a prop armature and a collider, and none that the Explorer hides", async () => {
    const triangles = async (options: SyntheticOptions) => {
      const result = await runProps({ triangles: 4000, ...options });
      return of(result, "props").find((f) => f.data?.metric === "triangles")?.measured;
    };
    assert.equal(await triangles({ meshName: "stage" }), 4000);
    assert.equal(await triangles({ meshName: "BaseMesh_stage" }), 4000);
    assert.equal(await triangles({ triangles: 12, colliderTriangles: 4000 }), 4000);
    for (const meshName of ["Avatar_BaseMesh", "Body_Reference.001", "M_Mask_Eyes"]) {
      assert.equal(await triangles({ meshName, prop: {} }), undefined, meshName);
    }
    // the Explorer names each primitive of a mesh with several "<mesh>/Primitive<n>", which it does not hide
    assert.equal(await triangles({ extraMaterials: 1 }), 8000);
  });

  it("counts only the scene that the Explorer shows", async () => {
    const result = await runProps({ prop: {}, otherSceneTriangles: 4000 });
    assert.equal(of(result, "props").length, 0);
    const none = await runProps({ prop: { triangles: 4000 }, defaultScene: false });
    assert.equal(none.checks.length, 0);
  });

  it("errors when the prop exceeds the triangle budget", async () => {
    const result = await runProps({ prop: { triangles: 4000 } });
    const errors = of(result, "props").filter((f) => f.data?.metric === "triangles");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].severity, "error");
    assert.equal(errors[0].measured, 4000);
    assert.equal(errors[0].limit, manifest.emote.propMaxTriangles);
  });

  it("errors when the prop has too many materials and textures", async () => {
    const result = await runProps({ prop: { materials: 3, texturedMaterials: 3 } });
    const findings = of(result, "props");
    assert.ok(findings.some((f) => f.data?.metric === "materials" && f.severity === "error"));
    assert.ok(findings.some((f) => f.data?.metric === "textures" && f.severity === "error"));
  });

  it("errors when the prop rig has too many bones", async () => {
    const result = await runProps({ prop: { bones: manifest.emote.propMaxBones + 1 } });
    const errors = of(result, "props").filter((f) => f.data?.metric === "bones");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].severity, "error");
  });

  it("passes a prop within all budgets", async () => {
    const result = await runProps({ prop: { triangles: 100, materials: 2, texturedMaterials: 2, bones: 4 } });
    assert.equal(of(result, "props").length, 0);
  });
});
