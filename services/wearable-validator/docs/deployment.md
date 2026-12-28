# Deployment

## The image

`nix build .#image-wearable-validator` (`infra/containers/wearable-validator.nix`, in the flake's `legacyPackages`)
builds `foundation-wearable-validator:nix` for AMD64 and ARM64 Linux: Node 24 with the job, its rule book and their
production dependencies (`infra/packages/wearable-validator.nix`), and the Explorer's `item_render` under Mesa's
software Vulkan driver, so it needs no GPU. Its entrypoint is `tini`, its command `wearable-validator-job`.
`profile-images-images.yml` builds it for linux/arm64 in a job of its own after the profile-images image, which
shares its renderer build, runs the self-test's render part in it, and publishes it to
`QUAY_WEARABLE_VALIDATOR_REPOSITORY` when that variable is set. Pair it with
the APIs image of the same commit: the job speaks the builder's validator routes.

Run one container, one replica. It polls, so it needs no inbound port and no scheduler; a second replica would claim
other requests and is safe, but the load (about one review a day) does not call for it.

## What an operator sets

On the node (`catalyst serve`):

- `WEARABLE_VALIDATOR_CALLBACK_SECRET`, at least 32 bytes;
- `builder-auto-curation` on, in the `builder` flags document or this node's override (`builder-auto-curation-review-flow`
  as well for a verdict that acts on a curation);
- `CREATE_WRITES_ENABLED=true`.

On the job's container:

- `WEARABLE_VALIDATOR_CALLBACK_SECRET`: the node's value;
- `BUILDER_API_URL`: the node's builder API, such as `https://node.example/builder-api`;
- `DCL_PEER_BASE`: the node's root, which serves the base avatars;
- `ANTHROPIC_OAUTH_SETUP_TOKEN`: the model credential, a `claude setup-token`;
- `LP_NUM_THREADS`: the container's CPU limit (4 by default);
- a writable `/tmp` (the root may be read-only) and memory for the renderer and Node together.

The other variables are in the [README](../README.md#configuration).

## Isolation

Creators' files are hostile input. The code checks run in a worker thread with a deadline. The job runs as root so
that it can start `item_render` as the image's unprivileged account (`ITEM_RENDER_USER`, 1000:1000), which cannot read
the job's environment: an exploit in the renderer reaches neither the callback secret nor the model credential. The
renderer inherits only the variables it needs, writes only to its own folders under `ITEM_RENDER_WORK_DIR`, reads the
item's files from a folder it cannot change, and is never handed a model that names a file outside the item. Run as
any other user, the job starts the renderer as itself, without that isolation, and logs a warning.

## Checking a deployed container

```sh
/bin/wearable-validator-self-test            # render and model
/bin/wearable-validator-self-test claim      # only when named: it may take a real request's claim
```

One JSON line per part, each falsifiable:

- `claim`: a signed claim answered 200 or 204, which proves the secret, the route, the flag and the clocks agree. It
  runs only when named: a request it claims is not worked on, uses one of that request's three claims, and is offered
  again only once its lease lapses. Run it on a node with no pending request, or a test node.
- `render`: the image's fixture hat drawn for both body shapes, with `render-valid` passing, then drawn again by the
  same renderer to the same pictures: the renderer's first job draws as its later ones do.
- `model`: one `thumbnail-honesty` call on the fixture's pictures, answered.

A part whose settings are missing is skipped; the command exits 1 when a part that ran failed.

## At start and while running

- At start the job draws a stock wearable by its urn. A renderer that cannot draw (a driver, the realm, the network)
  stops the job with an error line, so the container restarts instead of spending the requests' claims.
- Logs: one JSON line per event on stdout (`LOG_FORMAT=json`): each claim, item, renderer start and failure (with its
  last log lines), model call, picture upload, verdict and retry.
- A stop (`SIGTERM`) cuts the item in hand and posts the verdict with it and the rest undecided, so the builder frees
  the request after its backoff instead of waiting for the lease to lapse. Posting it may take up to about 165 s, so
  give the deployment a stop grace period of at least 180 s; a container killed sooner loses the verdict, and the
  request waits for its lease to lapse.

## Local development

- `pnpm run job` with `BUILDER_API_URL`, `WEARABLE_VALIDATOR_CALLBACK_SECRET` and `DCL_PEER_BASE` set, and
  `ITEM_RENDER_BIN` pointing at an `item_render` built as `apps/bevy-explorer/README.md` ("Wearable validator
  pictures") says. On macOS it draws with Metal.
- `pnpm run self-test render --out <dir>` draws the fixture and writes its pictures to `<dir>`.
