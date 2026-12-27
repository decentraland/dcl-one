import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { manifest, validate, type Result } from "../../../index.js";
import { of, runChecks } from "#test/helpers/emote.js";
import { syntheticGlb, syntheticZip } from "#test/helpers/synthetic.js";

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
  const social = (otherClips: Record<string, unknown> = {}) => ({
    category: "greetings",
    loop: false,
    startAnimation: { loop: true, Armature: { animation: "Five_Start" } },
    randomizeOutcomes: false,
    outcomes: [{ title: "Five", loop: false, clips: { Armature: { animation: "Five_Avatar" }, Armature_Other: { animation: "Five_Other" }, ...otherClips } }]
  });
  const modelWith = (clips: string[]) => syntheticGlb({ animations: clips.map((name) => ({ name, seconds: 1 })) });

  async function runSocial(clips: string[], emoteDataADR74 = social()): Promise<Result> {
    return validate({ files: new Map([["model.glb", await modelWith(clips)]]), metadata: { name: "High five", emoteDataADR74 } }, { checks: ["animation-clips"] });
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

  it("errors when a social emote's clips share a name", async () => {
    const result = await runSocial(["Five_Start", "Five_Avatar", "Five_Other", "Five_Avatar", "Five_Avatar"]);
    const errors = of(result, "animation-clips");
    assert.equal(errors.length, 1);
    assert.deepEqual(errors[0].data, { clips: ["Five_Avatar"] });
  });

  it("errors on a clip named under a key that is not one of the emote's armatures", async () => {
    const clips = ["Five_Start", "Five_Avatar", "Five_Other", "Five_Prop"];
    assert.equal((await runSocial(clips, social({ Armature_Prop: { animation: "Five_Prop" } }))).checks[0].status, "passed");
    const inOutcome = social({ Whatever: { animation: "Five_Prop" } });
    const inStart = { ...social(), startAnimation: { loop: true, Armature: { animation: "Five_Start" }, Armature_Other: { animation: "Five_Prop" } } };
    for (const emoteData of [inOutcome, inStart]) {
      const errors = of(await runSocial(clips, emoteData), "animation-clips");
      assert.equal(errors.length, 1);
      assert.match(errors[0].message, /"Five_Prop"/);
    }
  });

  it("errors when a social emote's prop clip diverges from the avatar clip it plays with", async () => {
    const clip = (animation: string) => ({ animation });
    const emoteData = {
      ...social(),
      startAnimation: { loop: true, Armature: clip("Start_Avatar"), Armature_Prop: clip("Start_Prop") },
      outcomes: [{ title: "Five", loop: false, clips: { Armature: clip("Five_Avatar"), Armature_Other: clip("Five_Other"), Armature_Prop: clip("Five_Prop") } }]
    };
    const run = async (seconds: Record<string, number>): Promise<unknown[]> => {
      const glb = await syntheticGlb({ animations: Object.entries(seconds).map(([name, length]) => ({ name, seconds: length })) });
      const result = await validate({ files: new Map([["model.glb", glb]]), metadata: { name: "High five", emoteDataADR74: emoteData } }, { checks: ["animation-clips"] });
      return of(result, "animation-clips").map((f) => f.data?.clips);
    };
    // the start and the outcome may differ from each other, and so may the other avatar
    const matching = { Start_Avatar: 1, Start_Prop: 1, Five_Avatar: 2, Five_Prop: 2, Five_Other: 3 };
    assert.deepEqual(await run(matching), []);
    assert.deepEqual(await run({ ...matching, Start_Prop: 4 }), [["Start_Prop", "Start_Avatar"]]);
    assert.deepEqual(await run({ ...matching, Five_Prop: 1 }), [["Five_Prop", "Five_Avatar"]]);
  });

  for (const [shape, embedded] of [["beside its name", { name: "High five", ...social() }], ["under emoteDataADR74", { name: "High five", emoteDataADR74: social() }]] as const) {
    it(`reads the clips that an emote.json names ${shape}`, async () => {
      const checks = ["animation-clips", "social-outcomes"];
      const zip = async (clips: string[]): Promise<Uint8Array> => syntheticZip({ kind: "emote", manifest: embedded, glb: await modelWith(clips) });
      const passed = await validate(await zip(["Five_Start", "Five_Avatar", "Five_Other"]), { checks });
      assert.deepEqual(passed.checks.map((row) => [row.check, row.status]), checks.map((check) => [check, "passed"]));
      const missing = await validate(await zip(["Five_Start", "Five_Avatar"]), { checks });
      assert.deepEqual(missing.findings.map((f) => [f.check, f.where]), [["social-outcomes", "Five_Other"]]);
    });
  }

  it("passes a matching _Avatar/_Prop pair", async () => {
    const result = await runChecks(
      { animations: [{ name: "Wave_Avatar", seconds: 2 }, { name: "Wave_Prop", seconds: 2 }] },
      ["animation-clips"]
    );
    assert.equal(of(result, "animation-clips").length, 0);
  });
});
