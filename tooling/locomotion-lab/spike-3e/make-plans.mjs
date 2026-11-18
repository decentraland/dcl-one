// Writes plans/*.json. pacing: Hz of the simulated engine frame loop, or "raf" (worker rAF).
import fs from "node:fs";
const PATHS = ["js", "as", "porf", "qjs", "sab-wait", "sab-spin", "postmessage"];
const work = { 144: 3, 60: 6, raf: 2 };
const paced = (pacing, load, durationS) => PATHS.map((path) => ({ path, pacing, frameWorkMs: work[pacing], durationS, budgetMs: 2, load }));
const micro = (load) => PATHS.map((path) => ({ micro: true, path, batches: 300, calls: path === "postmessage" ? 3000 : 20000, load }));
const plans = {
  smoke: { runs: [...paced(144, 0, 2), ...micro(0).map((r) => ({ ...r, batches: 20, calls: 300 }))] },
  micro: { runs: [...micro(0), ...micro(4)] },
  paced144: { runs: paced(144, 0, 20) },
  paced60: { runs: paced(60, 0, 20) },
  pacedRaf: { runs: paced("raf", 0, 20) },
  load144: { runs: paced(144, 4, 20) },
};
fs.mkdirSync("plans", { recursive: true });
for (const [name, p] of Object.entries(plans)) fs.writeFileSync(`plans/${name}.json`, JSON.stringify({ name, ...p }, null, 1));
console.log(Object.keys(plans).join(" "));
