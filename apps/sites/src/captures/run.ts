// Captures Sites' buy flows: `pnpm exec tsx src/captures/run.ts [--kit] [--views shop/buy/…] [--viewports …] [--out …]`,
// with the options of library/ui's runner (captures/options.ts), over the Sites target (target.ts). Out: build/captures.
// `--kit`, first, captures the checkout kit's views (kit.tsx) instead.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capture } from "../../../../library/ui/captures/runner.ts";
import { parseCaptureArgs } from "../../../../library/ui/captures/options.ts";
import { sitesTarget } from "./target";

const out = fileURLToPath(new URL("../../build/captures", import.meta.url));
const [first, ...rest] = process.argv.slice(2);
const kit = first === "--kit";
const args = kit ? rest : process.argv.slice(2);
await capture(parseCaptureArgs(args, path.resolve(out)), { target: sitesTarget, search: kit ? "kit" : "" });
