// Bundled by esbuild into build/qjs-cell.js: QuickJS (the engine Javy embeds) compiled to wasm,
// running the plain-TS movement cell interpreted. Exposes a sync step() like the other cells.
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-browser-release-sync";

export async function createQuickJsCell(source) {
  const QuickJS = await newQuickJSWASMModuleFromVariant(variant);
  const vm = QuickJS.newContext();
  const script = source.replace(/^export\s+/gm, "");
  vm.unwrapResult(vm.evalCode(script)).dispose();
  const stepFn = vm.getProp(vm.global, "step");
  const getters = ["getVelY", "getVelZ", "getYaw"].map((n) => vm.getProp(vm.global, n));
  const out = new Float64Array(4);
  return {
    step(args) {
      const handles = new Array(args.length);
      for (let k = 0; k < args.length; k++) handles[k] = vm.newNumber(args[k]);
      const r = vm.unwrapResult(vm.callFunction(stepFn, vm.undefined, ...handles));
      out[0] = vm.getNumber(r); r.dispose();
      for (const h of handles) h.dispose();
      for (let k = 0; k < 3; k++) {
        const g = vm.unwrapResult(vm.callFunction(getters[k], vm.undefined));
        out[k + 1] = vm.getNumber(g); g.dispose();
      }
      return out;
    },
  };
}
