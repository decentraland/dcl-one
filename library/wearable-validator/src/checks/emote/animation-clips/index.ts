/**
 * E-02 Animation clips — one avatar clip plus an optional prop clip of equal length, or for a social emote the clips its
 * metadata names, so the runtime knows exactly what to play.
 */
import type { Animation } from "@gltf-transform/core";
import { clipDuration, emoteOnly, outcomeClips, propPairs, round3, startClips } from "../../../logic/animation.js";
import { listSome } from "../../../logic/format.js";
import { finding, type CheckContext, type CheckDefinition, type CheckMeta, type Finding } from "../../../types.js";
import { EMOTES } from "../../docs.js";

const meta: CheckMeta = { name: "animation-clips", group: "emote", rule: "E-02", docs: `${EMOTES}#number-of-animations` };

/** Every clip a social emote's start animation and outcomes name; null for any other emote, which names none. */
function socialClips({ emoteData }: CheckContext["item"]): Set<string> | null {
  if (!emoteData?.startAnimation || !emoteData.outcomes) return null;
  const names = new Set([...startClips(emoteData.startAnimation), ...emoteData.outcomes.flatMap(outcomeClips)]);
  return names.size > 0 ? names : null;
}

/** The finding on a prop clip that does not run as long as the avatar clip it plays with, if it does not. */
function lengthFinding(avatar: Animation, prop: Animation, tolerance: number, where: string): Finding[] {
  const avatarSeconds = clipDuration(avatar);
  const propSeconds = clipDuration(prop);
  if (Math.abs(avatarSeconds - propSeconds) <= tolerance) return [];
  return [
    finding(
      meta,
      "error",
      `The prop clip "${prop.getName()}" runs ${round3(propSeconds)} s but the avatar clip "${avatar.getName()}" runs ${round3(avatarSeconds)} s — both clips must have the same length (within ${tolerance} s). Re-export them with matching frame ranges.`,
      { where, measured: round3(propSeconds), limit: round3(avatarSeconds), data: { clips: [prop.getName(), avatar.getName()] } }
    )
  ];
}

export const animationClips: CheckDefinition = {
  ...meta,
  title: "Animation clips",
  describe: "one avatar clip plus an optional prop clip; _Avatar/_Prop suffixes and equal lengths when both exist; a social emote has the clips its metadata names, each name once, and prop clips as long as the avatar clips they play with",
  explanation: "An emote has one avatar animation — plus one prop animation of the same length if it uses a prop — named with the _Avatar/_Prop convention. A social emote has the animations its start and outcomes use, each with its own name; a prop animation has the length of the avatar animation it plays with.",
  fix: "Keep exactly one avatar action (plus one prop action of the same length if the emote has a prop) and name them Name_Avatar / Name_Prop. In a social emote, keep only the clips its start animation and outcomes use, and give each one its own name.",
  details: "Counts the clips: more than the allowed set fails; a two-clip emote must be the _Avatar/_Prop pair with matching lengths (within one frame). In a social emote, a clip that neither the start animation nor an outcome names fails, and so does a name that more than one clip has; the avatar and prop clips of the start animation, and those of each outcome, must have matching lengths too.",
  appliesTo: emoteOnly,
  measure: (ctx) => {
    const names = ctx.models.flatMap((m) => m.doc.getRoot().listAnimations().map((a) => a.getName() || "(unnamed)"));
    return names.length > 0 ? `${names.length}: ${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}` : "no clips";
  },
  run: (ctx) => {
    const findings: Finding[] = [];
    const { maxClipsWithProps, maxSocialOutcomes, propClipLengthToleranceSeconds } = ctx.manifest.emote;
    const social = socialClips(ctx.item);
    for (const model of ctx.models) {
      const anims = model.doc.getRoot().listAnimations();
      const names = anims.map((a) => a.getName());
      if (anims.length === 0) {
        findings.push(
          finding(meta, "error", "No animation clips found — an emote GLB must contain the animation (one clip, or an _Avatar + _Prop pair).", {
            where: model.mainFile,
            measured: 0
          })
        );
        continue;
      }
      if (social) {
        const unused = names.filter((name) => !social.has(name));
        if (unused.length > 0) {
          findings.push(
            finding(
              meta,
              "error",
              `Neither the start animation nor an outcome uses ${listSome(unused.map((name) => `"${name}"`))}. Remove the extra clips, or use them in the start animation or an outcome.`,
              { where: model.mainFile, data: { clips: unused } }
            )
          );
        }
        const seen = new Set<string>();
        const repeated = new Set<string>();
        for (const name of names) {
          if (seen.has(name) && social.has(name)) repeated.add(name);
          seen.add(name);
        }
        if (repeated.size > 0) {
          const clips = [...repeated];
          findings.push(
            finding(
              meta,
              "error",
              `More than one clip is named ${listSome(clips.map((name) => `"${name}"`))}. The start animation and the outcomes pick a clip by its name: rename or remove the repeated clips.`,
              { where: model.mainFile, data: { clips } }
            )
          );
        }
        const compared = new Set<string>();
        for (const { avatar, prop } of propPairs(ctx.item.emoteData ?? {}, maxSocialOutcomes)) {
          const [avatarClip, propClip] = [avatar, prop].map((name) => anims.find((anim) => anim.getName() === name));
          const pair = JSON.stringify([avatar, prop]);
          if (!avatarClip || !propClip || compared.has(pair)) continue;
          compared.add(pair);
          findings.push(...lengthFinding(avatarClip, propClip, propClipLengthToleranceSeconds, model.mainFile));
        }
        continue;
      }
      if (anims.length > maxClipsWithProps) {
        findings.push(
          finding(
            meta,
            "error",
            `${anims.length} animation clips found — an emote may have at most ${maxClipsWithProps} (one "_Avatar" clip plus an optional "_Prop" clip). Merge or remove the extras.`,
            { where: model.mainFile, measured: anims.length, limit: maxClipsWithProps, data: { clips: names } }
          )
        );
      }
      if (anims.length >= 2) {
        const avatar = anims.find((a) => a.getName().endsWith("_Avatar"));
        const prop = anims.find((a) => a.getName().endsWith("_Prop"));
        if (!avatar || !prop) {
          findings.push(
            finding(
              meta,
              "error",
              `With ${anims.length} clips, one must end in "_Avatar" and one in "_Prop" — found: ${names.join(", ")}. Rename the clips.`,
              { where: model.mainFile, data: { clips: names } }
            )
          );
        } else {
          findings.push(...lengthFinding(avatar, prop, propClipLengthToleranceSeconds, model.mainFile));
        }
      }
    }
    return findings;
  }
};
