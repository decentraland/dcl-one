// The scene worker global: what scene code may name, and what is removed before it runs.
// Kept apart from sandbox_worker.js, whose bundle must export nothing.

const ECMA_GLOBALS = [
  "AggregateError",
  "Array",
  "ArrayBuffer",
  "Atomics",
  "BigInt",
  "BigInt64Array",
  "BigUint64Array",
  "Boolean",
  "DataView",
  "Date",
  "decodeURI",
  "decodeURIComponent",
  "encodeURI",
  "encodeURIComponent",
  "Error",
  "escape",
  "eval",
  "EvalError",
  "FinalizationRegistry",
  "Float32Array",
  "Float64Array",
  "Function",
  "Infinity",
  "Int16Array",
  "Int32Array",
  "Int8Array",
  "isFinite",
  "isNaN",
  "Intl",
  "JSON",
  "Map",
  "Math",
  "NaN",
  "Number",
  "Object",
  "parseFloat",
  "parseInt",
  "Promise",
  "Proxy",
  "RangeError",
  "ReferenceError",
  "Reflect",
  "RegExp",
  "Set",
  "SharedArrayBuffer",
  "String",
  "Symbol",
  "SyntaxError",
  "TypeError",
  "Uint16Array",
  "Uint32Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "undefined",
  "unescape",
  "URIError",
  "WeakMap",
  "WeakRef",
  "WeakSet",
  "WebAssembly",
];

const TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];

// The worker and the scoped scene share one explicit list. Worker-only entries support
// the WebAssembly runtime and the shared EventTarget prototype. Context entries are
// supplied by the sandbox.
const SCENE_GLOBALS = [
  ...ECMA_GLOBALS,
  ...TIMERS,
  "AbortController",
  "AbortSignal",
  "Blob",
  "DOMException",
  "Event",
  "EventTarget",
  "FormData",
  "Headers",
  "ReadableStream",
  "Request",
  "Response",
  "TextDecoder",
  "TextEncoder",
  "URL",
  "URLSearchParams",
  "WebSocket",
  "atob",
  "btoa",
  "performance",
  "queueMicrotask",
  "structuredClone",
];
const WORKER_GLOBALS = [
  ...SCENE_GLOBALS,
  "addEventListener",
  "console",
  "crypto",
  "dispatchEvent",
  "globalThis",
  "removeEventListener",
  "self",
];
const CONTEXT_GLOBALS = ["BroadcastChannel", "Deno", "console", "localStorage", "require"];
const sceneNames = new Set([...SCENE_GLOBALS, ...CONTEXT_GLOBALS, "fetch"]);
const workerNames = new Set(WORKER_GLOBALS);

// Chromium puts two immutable legacy file-system mode constants on the worker's
// prototype. Accept only their exact numeric values. They carry no capabilities.
const legacyConstants = new Map([["TEMPORARY", 0], ["PERSISTENT", 1]]);

export function createSceneScope(context, worker = self) {
  // WebIDL timers need the real worker as their receiver.
  for (const name of TIMERS) {
    Object.defineProperty(context, name, { configurable: false, writable: true, value: worker[name].bind(worker) });
  }
  const proxy = new Proxy(context, {
    has() {
      return true;
    },
    get(_target, key) {
      if (key === "globalThis" || key === "global") return proxy;
      if (!sceneNames.has(key)) return undefined;
      return Object.hasOwn(context, key) ? context[key] : worker[key];
    },
  });

  const preamble = [...sceneNames]
    .filter((name) => !CONTEXT_GLOBALS.includes(name) || Object.hasOwn(context, name))
    .map((name) => `const ${name} = globalThis.${name};`)
    .join("\n");
  return { proxy, preamble };
}

function prune(object, keep) {
  for (let owner = object; owner !== null && owner !== Object.prototype; owner = Object.getPrototypeOf(owner)) {
    for (const name of Reflect.ownKeys(owner)) {
      if (!keep(owner, name) && !Reflect.deleteProperty(owner, name)) {
        throw new Error(`Cannot remove unexpected scene global property ${String(name)}`);
      }
    }
  }
}

// Called after scene construction has captured its own OPFS scene_storage/<scene hash>/
// handle and before preloading modules or executing scene code.
export function scrubSceneGlobal(worker, sceneFetch) {
  prune(worker.navigator, () => false);
  prune(worker, (owner, name) => {
    if (workerNames.has(name)) return true;
    if (owner === worker && name === "fetch") return worker.fetch === sceneFetch;
    if (!legacyConstants.has(name)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(owner, name);
    return !descriptor.configurable && descriptor.writable === false &&
      descriptor.value === legacyConstants.get(name);
  });
}
