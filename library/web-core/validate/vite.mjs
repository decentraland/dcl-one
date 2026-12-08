// Build alias for the validation seam: `dcl-validate-impl` names the checker, or a no-op in performance builds (DCL_PERF=1).
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export const PERF = process.env.DCL_PERF === "1";

export function validateAliasObject() {
  return { "dcl-validate-impl": here("./checked.ts") };
}

export function validateImplAlias() {
  return { find: "dcl-validate-impl", replacement: here(PERF ? "./unchecked.ts" : "./checked.ts") };
}
