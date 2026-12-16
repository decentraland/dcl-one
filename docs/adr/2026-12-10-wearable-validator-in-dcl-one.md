# ADR: The wearable validator lives in this repository, in TypeScript

- Status: Accepted
- Date: 2026-12-10

## Context

The wearable validator is the wearable and emote rule book as code, and the job that applies it
to collections published in the builder. The rule book runs in two places: the item editor in
`/create`, in the browser, and the review of a published collection. Both must report the same
findings in the same words, so a creator sees in the editor what curation will say.

The builder records each review request as a row and lets the validator claim it
([decision](2026-11-21-builder-validator-pulls-reviews.md)): claims, leases, retries and the
verdict's handling are the builder's. The rule book and a job that speaks that contract are
what this decision places.

The rules change often: a rules release is a governance act, and the manifest's numbers are
read by the Blender toolkit as well. A review renders each item and asks a model about the
pictures. About one review a day is requested, 28 at most.

## Decision

- **The rule book is `library/wearable-validator`.** A first-party copy of the package
  (checks, manifest, CLI, the renderer and model adapters), Apache-2.0, installed with pnpm.
  Its root entry stays isomorphic: no Node built-ins. Sites installs it from the tree, so the
  editor and the review run one version.
- **The job is `services/wearable-validator`.** It imports the library by package name only.
  It is one container, one replica: it asks the builder for a claim every minute, sleeps when
  there is none, extends its lease while it works and posts one verdict. It holds the validator
  secret and the model credential, and no database or Slack credential.
- **Both stay in TypeScript.** The rule book must run in the browser from the source the review
  runs. A Rust rule book would reach the browser as a wasm module behind a JavaScript surface
  for the manifest and the creator-facing texts, and its port would hold rule changes for its
  duration. The job is glue around the library. The request table, leases and verdict handling
  are the builder's, in Rust.
- **The package is not published.** Its consumers are in this tree. The Blender toolkit reads
  `library/wearable-validator/src/manifest/manifest.json` from this repository at a commit; the
  keys it reads (`version`, `triangles`, `textures`, `materials`, `emote`, `fileSize` and what
  they hold) are not renamed or moved.
- **The builder posts to Slack; the job does not.** The verdict carries every finding and the
  model's summary. The job stores an item's pictures in the builder's file store through a
  signed route that accepts them only for the current claim, and the verdict names them by hash.
- **The Explorer's renderer draws the pictures.** A headless entry beside `avatar_render` takes
  an item from local files and draws it worn and on its own. The job starts it as another Linux
  user that cannot read the job's environment, with a deadline for each job.
- **Base avatars come from the node.** The renderer's realm is the node the job serves, as for
  the profile image worker; the image carries no avatar files and no public catalyst is asked.
- **Pictures show the item and nothing else.** A bare base avatar, a transparent background and
  a camera fitted to the item's bounds, so the item fills the picture whatever its size.
- **The first release includes the visual checks.** The job does not go live with the
  deterministic checks alone: the render entry, its time under software rendering inside the
  lease and base avatars from the node are part of it. Verdicts that change because the
  pictures are now the Explorer's are reviewed by the rule book's owner before this job
  replaces the current one.
- **The worker service review does not apply by its letter.** The job is a Node process that
  claims over signed HTTP, not a `catalyst` subcommand fed by a PostgreSQL job table. Its
  claim, lease and retry behaviour is the builder's validation-request contract, which the
  builder's tests hold.

## Rejected options

- **A Rust port of the rule book:** two implementations while both run, a wasm module in the
  editor, and no gain at one review a day.
- **Keeping the queue:** the review flow needs the request row for its limits, retries and
  timeline, so a queue would hold the same fact twice, and a node would need AWS for curation.
- **`serve` starting the job, as it starts `cast-bot`:** a renderer of creator files and a model
  credential in the APIs image.
- **The job reading the request table by SQL:** database credentials in the process that parses
  creator files.
- **A scheduled task instead of a polling container:** no workload here is started by a
  scheduler, and every deployment would have to configure one.
- **Base avatars from files in the image:** a second copy of the base catalogue that the node
  already serves, kept current by hand.

## Consequences

- A rule change is one pull request that reaches the editor and the review together.
- Tools outside this repository that take the rules from the npm package, such as the
  standalone creators site and the Blender toolkit's rule sync, receive no rule change after the
  package's last published version. Each reads `manifest.json` from this repository or is
  retired.
- The tree gains a Node workload with an image of its own.
- A review waits up to a minute for the job's next claim.
- The Explorer's avatar crates gain a consumer: a change that breaks the render entry is caught
  by its tests.
- The pictures a review judges are the Explorer's. A change to the thresholds or prompts that
  read them is a rules release.
- A review needs the node's base wearables to be served: a node that cannot answer for them
  cannot draw.
- New folders: `library/wearable-validator` and `services/wearable-validator`, both for
  deliverable 5 (`/create`: collections and curation). `services/wearable-validator` is a Node
  workload outside the `catalyst` workspace, an exception in the
  [layout decision](2026-10-19-organizing-library-services-folders.md).
