# @dcl-regenesislabs/wearable-validator

Decentraland's wearable and emote rule book as code. Hand it a Builder zip, a `.glb` or a published item and it returns every problem at once: what is wrong, where, the measured value against the limit, and how to fix it.

- **38 code checks** (files, model, emote, content) run anywhere: browser or Node.
- **4 visual checks** render the item and ask Claude to judge it. They run on a Node server only, with the Explorer's headless `item_render`.
- **1 code review** (`smart-wearable-code`, group `code`) has Claude read a smart wearable's scene and bundle as text, never running it: it says what the code does, and malicious or spam code fails the item. It needs only the `/ai` reviewer.

## In the browser: the code checks

Works with any bundler and needs no Node polyfills.

```ts
import { validate, fixes } from "@dcl-regenesislabs/wearable-validator";

const bytes = new Uint8Array(await file.arrayBuffer()); // a Builder .zip or a bare .glb
const result = await validate(bytes);

result.passed; // a full run: false on any error, true when everything was checked and passed, null when a check was skipped; a bare .glb or a subset: always null
for (const finding of result.findings) {
  console.log(finding.severity, finding.message, finding.where, finding.measured, finding.limit);
  console.log("How to fix:", fixes[finding.check], finding.docs);
}
```

A published item works the same way:

```ts
import { validate, fetchCatalystItem, parseItemReference } from "@dcl-regenesislabs/wearable-validator";

// a marketplace or shop item URL, or a urn:decentraland:… reference
const item = await fetchCatalystItem(parseItemReference("https://decentraland.org/marketplace/contracts/0x…/items/0")!);
const result = await validate({ files: item.files, metadata: item.metadata, content: item.content });
```

## On a Node server: code and visual (AI) checks

The visual checks need three things next to the package:

1. **The peer**, pinned exactly in the consumer's dependencies: `@earendil-works/pi-ai` `0.84.1`
2. **The renderer**: the Explorer's `item_render` (`rendering/bevy-explorer/source/src/bin/item_render.rs`), which draws
   an item from local files with the engine's own avatar code, and a catalyst root that serves the base avatars. The
   wearable validator's image carries it under Mesa's software Vulkan driver (`infra/containers/wearable-validator.nix`);
   on a laptop, build it as `apps/bevy-explorer/README.md` ("Wearable validator pictures") says.
3. **A Claude setup token** (`claude setup-token`, `sk-ant-oat…`, valid about a year). API keys are refused.

```ts
import { validate } from "@dcl-regenesislabs/wearable-validator";
import { createNativeRenderer } from "@dcl-regenesislabs/wearable-validator/native";
import { createPiReviewer, setupTokenCredentials } from "@dcl-regenesislabs/wearable-validator/ai";

// one long-running item_render per process, reused across items and replaced every `jobsPerProcess` jobs
const renderer = await createNativeRenderer({ command: "item_render", realm: "https://node.example", build: "<renderer build id>" });
const reviewer = createPiReviewer({ credentials: setupTokenCredentials(process.env.ANTHROPIC_OAUTH_SETUP_TOKEN!) });

const result = await validate(zipBytes, {
  groups: ["files", "model", "emote", "content", "rendering"], // "rendering" adds the visual checks
  services: { renderer, reviewer }
});

await renderer.stop(); // on shutdown
```

- **The pictures:** a bare base avatar, a transparent background and a camera fitted to the item. The renderer is
  given the item's whole data block as it would be deployed (`removesDefaultHiding`, `outlineCompatible`,
  `springBones` included), with each wearable model file's content hash: the published one from `content` when the
  input has it, else the file's CIDv1. That hash is how the engine finds the model's spring bone parameters.
  `render-valid` counts the pixels whose alpha is above `renderValid.backgroundTolerance`; the model is shown each
  picture laid over `rendering.background`.
- **Isolation:** `user: { uid, gid }` starts the renderer as another user, which cannot read the caller's environment
  (the caller must be root). The renderer inherits only the variables it needs, and a model that names a file outside
  the item is refused before it is drawn. `probeRenderer()` draws a stock item by its urn: whether a host can render.
- **Renderer failures:** one the renderer says another run may pass (a download, its deadline, a crash) is an
  `errored` row with `retryable: true`. One the item is at fault for (it does not load, or draws nothing on its own)
  fails `render-valid` and skips the other visual checks.
- **Cost:** everything renders on the CPU, with no GPU. Each item makes at most two model calls.
- **Re-runs:** pass the earlier `result.captures` back as `captures` and only missing views are rendered again. A
  capture's key names the renderer build (`build`) and `rendering.recipeVersion`, so another renderer's pictures are
  never reused.
- **Safe failure:** visual findings are warnings. A missing render, a refused or malformed answer, or no `reviewer` never passes; the row becomes `skipped` or `errored` with the reason. Each visual row carries `review` (model, prompt version, token usage).

## Options

| Option | What it does |
| --- | --- |
| `checks` | Run only these checks by name (`"triangle-count"`; rule ids like `"M-01"` work too). The verdict becomes `null`. |
| `groups` | `files`, `model`, `emote`, `content` (the default set), `rendering` and `code`. |
| `category`, `itemType` | Hints for a bare `.glb`, which carries no metadata. |
| `onProgress` | Called as each check starts and finishes, for a live UI. |
| `signal` | An `AbortSignal` to cancel the run. |
| `captures`, `services` | The visual checks, above. |

## The result

- `passed`: `false` when any check found an error, even if other rows were `skipped` or `errored`; `true` when every check ran and none found an error; `null` when nothing failed but not everything was checked (a row that was `skipped` or `errored`: its `skipReason` says why). A bare `.glb` or a subset of checks is always `null`, errors or not.
- `summary`: `{ errors, warnings, checked, skipped }`.
- `checks[]`: one row per check, with `status` (`passed`, `failed`, `warning`, `skipped` or `errored`), `measured` and `skipReason`. An `errored` row with `retryable: true` may be answered by running that check again (its model call failed or timed out, or the answer could not be read); without it, running again would end the same way (an inconclusive answer, no model, a request over budget).
- `findings[]`: `check`, `severity`, `message` (written for creators), `where`, `measured`, `limit`, `rule`, `docs`.

Lookups:
- `checks` and `registry` describe every check: `explanation`, `fix`, `details`, `docs`.
- `fixes[name]` holds each check's fix steps.
- `manifest` holds every limit, and its `version` is the rules version.

## The manifest file

Every number the rules use is in one file, `library/wearable-validator/src/manifest/manifest.json`, which carries its
own `version`. Tools outside this tree, such as the Blender toolkit, read it from this repository at a commit or tag
by that path: it is not moved or renamed, and the keys they read (`version`, `triangles`, `textures`, `materials`,
`emote`, `fileSize` and what they hold) keep their names and places.

## Changing the rule book

The job (`services/wearable-validator`) and Sites (`apps/sites`) depend on this folder as a `file:` package: their
`pnpm install` copies it into their `node_modules`. After changing it, run `pnpm install` in each again, or they keep
running the copy they had.

## CLI

From this folder, after `pnpm install`:

```sh
pnpm exec tsx src/cli.ts validate item.zip [--checks triangle-count] [--groups model] [--json]
```

## Hostile input

Every input path is bounded before it is decoded: the zip's entry count and inflated size, PNG and JPEG pixels, and what a GLB's accessors and images unpack to. A file past a bound gets an error finding, never a crash. To read a zip for display or previews, use `unpackZip(bytes)`: it applies the same bounds and returns `{ files, emptyFiles }`.

## License

[Apache-2.0](LICENSE)
