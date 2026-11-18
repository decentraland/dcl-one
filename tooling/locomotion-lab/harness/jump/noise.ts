// Repeat noise of the reference: Unity r1 scored against Unity r2 with the jump score (same metrics and tolerances).
import { loadProfiles } from '../lib/profile.ts';
import { compareJumps, meanJumps, type JumpSet } from '../lib/jump.ts';
const ps = loadProfiles('unity-jump');
const by = new Map<string, any[]>();
for (const p of ps) by.set(p.scenario, [...(by.get(p.scenario) ?? []), p]);
const all: number[] = []; const fam = new Map<string, number[]>();
for (const [, [a, b]] of by) for (const r of compareJumps(meanJumps([a.meas.jump as JumpSet]), meanJumps([b.meas.jump as JumpSet]))) { all.push(r.nerr); fam.set(r.metric, [...(fam.get(r.metric) ?? []), r.nerr]); }
console.log(`unity r1 vs r2: ${(100 * all.reduce((x, y) => x + y, 0) / all.length).toFixed(1)} (n=${all.length})  ` + [...fam].map(([k, e]) => `${k} ${(100 * e.reduce((x, y) => x + y, 0) / e.length).toFixed(1)}`).join(', '));
const flags = new Set(ps.map((p) => JSON.stringify(p.flags))); const glide = ps.reduce((a, p) => a + (p.meas.glide ?? 0), 0); const mj = Math.max(...ps.map((p) => p.meas.maxJumpCount ?? 0));
console.log(`unity flags ${[...flags].join(' ')}  glide frames ${glide}  max jump_count ${mj}`);
