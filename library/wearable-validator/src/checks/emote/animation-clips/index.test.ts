import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { manifest, validate, type Result } from "../../../index.js";
import { of, runChecks } from "#test/helpers/emote.js";
import { syntheticGlb } from "#test/helpers/synthetic.js";

describe("animation-clips (E-02)", () => {
  it("errors when there are more clips than allowed", async () => {
    const result = await runChecks(
      {
        animations: [
          { name: "A_Avatar", seconds: 2 },
          { name: "B_Prop", seconds: 2 },
          { name: "C_Extra", seconds: 2 }
        ]
      },
      ["animation-clips"]
    );
    const errors = of(result, "animation-clips").filter((f) => f.severity === "error");
    assert.ok(errors.some((f) => f.measured === 3 && f.limit === manifest.emote.maxClipsWithProps));
  });

  it("errors when two clips lack the _Avatar/_Prop suffixes", async () => {
    const result = await runChecks(
      { animations: [{ name: "Foo", seconds: 2 }, { name: "Bar", seconds: 2 }] },
      ["animation-clips"]
    );
    const errors = of(result, "animation-clips").filter((f) => f.severity === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /_Avatar/);
  });

  it("errors when the prop clip length diverges from the avatar clip", async () => {
    const result = await runChecks(
      { animations: [{ name: "Wave_Avatar", seconds: 2 }, { name: "Wave_Prop", seconds: 3 }] },
      ["animation-clips"]
    );
    const errors = of(result, "animation-clips").filter((f) => f.severity === "error");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Wave_Prop/);
  });

  it("errors on an emote with no animation clips at all", async () => {
    const result = await runChecks({}, ["animation-clips"]);
    const errors = of(result, "animation-clips").filter((f) => f.severity === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].measured, 0);
  });

  // a start clip and one outcome, which both avatars play their own clip of
  async function runSocial(clips: string[]): Promise<Result> {
    const model = await syntheticGlb({ animations: clips.map((name) => ({ name, seconds: 1 })) });
    const emoteDataADR74 = {
      category: "greetings",
      loop: false,
      startAnimation: { loop: true, Armature: { animation: "Five_Start" } },
      randomizeOutcomes: false,
      outcomes: [{ title: "Five", loop: false, clips: { Armature: { animation: "Five_Avatar" }, Armature_Other: { animation: "Five_Other" } } }]
    };
    return validate({ files: new Map([["model.glb", model]]), metadata: { name: "High five", emoteDataADR74 } }, { checks: ["animation-clips"] });
  }

  it("passes a social emote whose metadata names every clip", async () => {
    const result = await runSocial(["Five_Start", "Five_Avatar", "Five_Other"]);
    assert.equal(result.checks[0].status, "passed");
  });

  it("errors on a clip that a social emote's metadata does not name", async () => {
    const result = await runSocial(["Five_Start", "Five_Avatar", "Five_Other", "Take_001"]);
    const errors = of(result, "animation-clips");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /"Take_001"/);
  });

  it("passes a matching _Avatar/_Prop pair", async () => {
    const result = await runChecks(
      { animations: [{ name: "Wave_Avatar", seconds: 2 }, { name: "Wave_Prop", seconds: 2 }] },
      ["animation-clips"]
    );
    assert.equal(of(result, "animation-clips").length, 0);
  });
});
