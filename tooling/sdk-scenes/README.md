# SDK test scenes

Each directory under [scenes](scenes) owns one example and its World parcels.
The projects use a shared SDK install. Their source and manifests stay unchanged
when a build selects a different SDK or World.

| Example | Try it |
| --- | --- |
| [Input modifier](scenes/0,1-input-modifier) | Choose Disable Jump, try jumping, then reset and jump again. |
| [Visibility](scenes/1,0-visibility-comp-propagation) | Look up at the cubes. The first invisible child leaves its grandchild visible. The second hides its grandchild. |
| [Pointer feedback](scenes/30,20-pointer-events-feedback) | Hover over each cube. Compare its outline and hover text with the label above it. |
| [Pointer lock](scenes/31,20-pointer-lock-control) | Click the Lock and Unlock cubes. The scene requests a lock again every ten seconds. |
| [Tween](scenes/79,-4-tween-following-cube) | Walk around the green cube, click the magenta pad and compare how the orange cube follows. |

## Add an example

Copy the closest example into `scenes/<x>,<y>-<feature>`. Keep its
`scene.json`, `src/index.ts` and any other source under `src/`. Put assets
under `assets/`. A project may include `main.crdt`. Use the public SDK.
Choose unused parcels, set the base and spawn, and add an action and expected
result to the table. Omit `worldConfiguration` and `sdkVersion` from source.
The deployment job sets both. Keep existing names and parcel assignments
stable. A deletion in Git leaves the deployed scene in place.

Run the same checks as a PR from this directory with Node 24.

```sh
node publish.mjs check
node --test scenes.test.mjs
```

Build a local copy without uploading anything. Omit the last argument to
build all examples. Each build needs a fresh destination.

```sh
corepack pnpm@12.21.0 install --ignore-scripts --frozen-lockfile
export RUNNER_TEMP="$(mktemp -d)"
node publish.mjs build 30,20-pointer-events-feedback
```

The resulting folder contains the project and a link to this directory's
installed packages. Run the preview from that folder with
`node_modules/.bin/sdk-commands start`. For a new API, use the exact
[SDK PR preview packages](../../library/js-sdk-toolchain/README.md#release-process)
in a disposable copy of this directory. Install all five aliases at the same
exact version before running the build command.
Exercise the new behavior in Web Explorer and include the scene path, SDK
version, steps and observations in the PR.

## Publish to the shared World

[SDK / Scenes](../../.github/workflows/sdk-scenes.yml) checks manifests,
parcel collisions and the selection and publication logic on PRs. It never
deploys from a PR. Main pushes select only scene folders with changes.

- For a push that also changes the SDK or protocol, the successful
  `SDK / Release` run supplies the exact SDK version from its package artifact.
  The workflow uses that push's revision and range. A failed release has no
  scene deployment.
- A scene-only edit keeps the SDK version on the active entity. A new
  standalone example uses [the checked-in version](package.json).
- Each selected example builds in a separate directory. The signer calls
  `sdk-commands deploy --skip-build --multi-scene` against
  `https://dcl.dev/worlds-content-server`. The job looks up the active
  entity by parcel and checks its scene ID, revision and SDK version before
  linking it on the merged PR. The link follows the live parcel. The run
  keeps a receipt with the entity ID, package manifest and resolved lockfile.

### Enable deployment

Use a dedicated mainnet NAME on a write-enabled node. Confirm the wallet
has deployment permission for every selected parcel. Configure a protected
GitHub environment named `sdk-test-scenes` restricted to `main`, with
`SDK_SCENES_WORLD` set to the lowercase full NAME and the signing wallet's
`DCL_PRIVATE_KEY` stored as an environment secret. Set the repository variable
`SDK_SCENES_ENABLED` to `true` to enable the jobs.

To retry, rerun the failed scene job while the release artifact is available
(seven days). The job refuses a scene whose source has changed on main, an
occupied parcel belonging to another scene or a changed footprint. An already
confirmed revision and SDK needs no second upload. A link proves publication.
Check the behavior in Explorer separately.
