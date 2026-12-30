/** E-09 Social outcomes — social emotes may declare a few outcomes, and every clip they name must really exist in the GLB (ADR-287). */
import { emoteOnly, outcomeClips, startClips } from "../../../logic/animation.js";
import { listSome } from "../../../logic/format.js";
import { finding, type CheckDefinition, type CheckMeta, type Finding } from "../../../types.js";
import { EMOTES } from "../../docs.js";

const meta: CheckMeta = { name: "social-outcomes", group: "emote", rule: "E-09", docs: `${EMOTES}#number-of-animations` };

export const socialOutcomes: CheckDefinition = {
  ...meta,
  title: "Social outcomes",
  describe: "social emote outcomes stay within the limit, and the start animation and outcomes reference clips that exist in the GLB",
  explanation: "Social emotes may define up to 3 outcomes. The start animation and each outcome point to animations that exist in the file.",
  fix: "Define at most 3 outcomes, and make the start animation and each outcome point to animation clips that exist in the GLB.",
  details: "When outcomes metadata exists: at most 3, with every clip the start animation and the outcomes name for an armature actually in the GLB.",
  appliesTo: (ctx) => {
    const base = emoteOnly(ctx);
    if (base !== true) return base;
    const emoteData = ctx.item.emoteData;
    if (emoteData && (emoteData.outcomes !== undefined || emoteData.startAnimation !== undefined)) return true;
    return "not a social emote — metadata carries no outcomes or startAnimation";
  },
  measure: (ctx) => {
    const outcomes = ctx.item.emoteData?.outcomes;
    return outcomes ? `${outcomes.length} outcomes` : undefined;
  },
  run: (ctx) => {
    const findings: Finding[] = [];
    const maxOutcomes = ctx.manifest.emote.maxSocialOutcomes;
    const emoteData = ctx.item.emoteData ?? {};
    const outcomes = Array.isArray(emoteData.outcomes) ? emoteData.outcomes : undefined;
    if (outcomes && outcomes.length > maxOutcomes) {
      findings.push(
        finding(meta, "error", `The emote declares ${outcomes.length} outcomes — social emotes may have at most ${maxOutcomes}. Remove the extra outcomes.`, {
          measured: outcomes.length,
          limit: maxOutcomes
        })
      );
    }
    if (emoteData.startAnimation != null && (!outcomes || outcomes.length === 0)) {
      findings.push(
        finding(meta, "error", "startAnimation is set but the emote has no outcomes — social emotes need both (ADR-287). Add outcomes or remove startAnimation.", {
          data: { hasOutcomes: false }
        })
      );
    }
    const clipNamesInGlb = new Set(ctx.models.flatMap((m) => m.doc.getRoot().listAnimations().map((a) => a.getName())));
    const clipsFound = listSome([...clipNamesInGlb]) || "none";
    const missing = (clips: string[], user: string, data?: Finding["data"]): Finding[] =>
      clips
        .filter((clip) => !clipNamesInGlb.has(clip))
        .map((clip) =>
          finding(
            meta,
            "error",
            `${user} references the clip "${clip}", which doesn't exist in the GLB (clips found: ${clipsFound}). Fix the clip name.`,
            { where: clip, data }
          )
        );
    findings.push(...missing(startClips(emoteData.startAnimation), "The start animation"));
    // the first finding refuses the outcomes past the limit
    outcomes?.slice(0, maxOutcomes).forEach((outcome, index) => findings.push(...missing(outcomeClips(outcome), `Outcome ${index + 1}`, { outcome: index + 1 })));
    return findings;
  }
};
