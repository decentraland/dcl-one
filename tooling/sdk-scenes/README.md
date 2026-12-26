# SDK test scenes

Each directory under [scenes](scenes) owns one example and its World parcels.
The projects use a shared SDK install. Their source and manifests stay unchanged
when a build selects a different SDK or World.

| Example | Try it |
| --- | --- |
| [Input modifier](scenes/0,1-input-modifier) | Choose Disable Jump, try jumping, then reset and jump again. |
| [Visibility](scenes/1,0-visibility-comp-propagation) | From left to right, compare a hidden child with propagation off and on, a hidden parent with propagation on and its child’s propagation off and on, then a visible pair. Click a child, then another cube to reparent it. Selecting itself or a descendant cancels the move. |
| [Pointer feedback](scenes/30,20-pointer-events-feedback) | Hover over each cube. Compare its outline and hover text with the label above it. |
| [Pointer lock](scenes/31,20-pointer-lock-control) | Click the Lock and Unlock cubes. The scene requests a lock again every ten seconds. |
| [Tween](scenes/79,-4-tween-following-cube) | Walk around and click the magenta pad. Compare how the same cube follows you in continuous mode (green) and Move mode (orange-red). |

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
in a disposable copy of this directory. Install the aliases for `@dcl/sdk`,
`@dcl/sdk-commands`, `@dcl/ecs`, `@dcl/react-ecs` and `@dcl/js-runtime` at
the same exact version before running the build command.
Exercise the new behavior in Web Explorer and include the scene path, SDK
version, steps and observations in the PR.

## Publish to the shared World

[SDK / Scenes](../../.github/workflows/sdk-scenes.yml) checks manifests,
parcel collisions and the selection and publication logic on PRs. It never
deploys from a PR. Main pushes select only scene folders with changes.

- For a push that also changes the SDK or protocol, the successful
  `SDK / Release` run supplies the exact SDK version from its package artifact.
  If that release fails or a newer run replaces it, the first successful
  main push release that includes the edit supplies the pin. The planner
  matches retained Actions push ranges and release runs by commit. It stops
  at the active source revision so a rerun cannot change an existing pin.
  A newer scene edit waits for that pin and supplies the latest source.
  A later feature change to the same scene takes precedence.
- A scene-only edit keeps the SDK version on the active entity. A new
  standalone example uses [the checked-in version](package.json).
- Each selected example builds on a runner without signing credentials.
  A fresh runner stages the project from Git, copies the compiled entry
  and uses the frozen CLI from the checked-in lockfile. The signing job
  accepts only its plan's artifact and checks the SDK version. It calls
  `sdk-commands deploy --skip-build --multi-scene` against
  `https://dcl.dev/worlds-content-server`. The job looks up the active
  entity by parcel and checks its scene ID, revision and SDK version before
  linking it on the merged PR. The link follows the live parcel. The run
  keeps a receipt with the entity ID, package manifest and resolved lockfile.

A changed pin resolves a lockfile before the frozen install. When selecting
a release artifact, the build checks the lockfile against the five SDK
tarballs in that artifact. The deployed entity keeps the five checksums
alongside its SDK version and release revision. Subsequent edits verify the
lockfile against those checksums and reject a snapshot without them.
This trusts the World and everyone who can deploy to its example parcels.
Keep write access limited to the dedicated deployer and trusted operators.
The release checksums cover only those five snapshot packages. A changed
pin can also resolve different build tools, including esbuild and TypeScript.
For a regular npm version, the entire tree uses registry integrity and the
resolved lockfile. The isolated build runner has no signing credentials.
To reproduce the install, check out the plan revision in a disposable copy,
use the matching run’s `package.json` from the scene build artifact and
`pnpm-lock.yaml` from the lock artifact, then run the frozen install above.

### Enable deployment

Use a dedicated mainnet NAME on a write-enabled node. Grant a separate
deployer wallet permission for the example parcels. Keep the NAME owner's
key out of GitHub.

1. Set the repository variable `SDK_SCENES_WORLD` to the lowercase full NAME.
2. Create the `sdk-test-scenes` environment. Under **Deployment branches and
   tags**, choose **Selected branches and tags** and add only the branch
   `main`. Store the deployer wallet's `DCL_PRIVATE_KEY` as an environment
   secret. Only the deploy job uses this environment. The signing CLI and
   its dependencies run with that key. Limit the wallet to deployments on
   this World and keep the key out of repository secrets.
3. Set the repository variable `SDK_SCENES_ENABLED` to `true`. To publish
   existing examples for the first time, include each in a scene-only PR.
   For example, update each `scene.json` description with its test steps.
   Changing the variable alone starts no workflow.

### Recovery and retirement

Main runs share a queue. A pending approval delays later runs.
[GitHub keeps up to 100 pending runs](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency).
Check cancelled runs for missed edits and rerun them after the queue drains.

The deploy matrix attempts to download a bundle for each planned scene.
A failed build can leave a deploy job waiting for environment approval.
Check that scene's build first. Without its artifact the job stops before
installing the CLI. Retry the failed build and its dependent job together.

A planning failure identifies the affected scene or push in the log.
Other selected scenes can still deploy. Rerun failed jobs while the SDK
release artifact is available (seven days). A full rerun creates a new plan
and needs fresh builds. The signer refuses a stale build, an occupied parcel
belonging to another scene or a changed footprint. A confirmed revision and
SDK need no second upload. The source check also applies to retries after
a failed link comment. If the scene changed on main, use the newer run’s
verified link. Check behavior in Explorer separately.

Keep the scene and release Actions runs until publication. The planner reads
the push range from the scene run title and fetches both commits. It stops
with an error if it needs more than 1,000 filtered runs. If a run,
commit or SDK artifact is unavailable, check the active entity and its SDK
pin before retrying. A scene-only edit still requires the original release
artifact if the corresponding feature never reached the World or its entity
was removed. Once that artifact expires, include an update to the scene
in the next SDK or protocol feature PR. Its successful main release supplies
a fresh pin. Verify the receipt before sharing the parcel link.

A folder name is the deployed scene ID. Before renaming or moving a scene,
pause publication for that example. Have the World administrator remove only
the old entity and verify that its parcels are free. Then publish the new
folder with its intended parcels. For a deletion, retire the old entity
separately. The workflow never removes World content.
