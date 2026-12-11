# Website pull-request previews

With publication enabled, an eligible PR receives one **Open website preview**
comment for Home, Shop, events and Create, connected to its own backend. Eligible
means open, not draft, authored by an organization member or owner, and built
from a branch in this repository. Forks do not publish automatically.

The link follows the latest successfully tested revision. The comment names the
PR head, tested merge revision and expiry. Public catalogue mirrors can take time
to warm up. The preview has disposable test data: updates and process replacement
can clear it. It has no production service credentials. The existing Explorer
preview handles game-specific review separately; website-only edits reuse a
qualifying Explorer build rather than rebuilding it.

## Enable publication

The hosting repository owns the dedicated preview resources and outputs. Apply
its reviewed infrastructure change before enabling this repository's publisher.
This incurs the load balancer baseline plus task, storage, logging and bandwidth
charges; the resource bounds are configured budgets, not cost measurements.

1. Create environment `sites-preview` with **Selected branches and tags**, allowing
   only branch `main`, and disable administrator bypass. Do this before enabling
   publication: naming a missing GitHub environment would create it unprotected.
2. Set repository variable `SITES_PREVIEW_ROLE_ARN` to the hosting output
   `sitesPreviewWriterRoleArn`.
3. Set repository variable `SITES_PREVIEW_CONFIG` to the hosting output
   `sitesPreviewConfig`. It contains nonsecret infrastructure identifiers, the
   slot count, expiry and registry budget. Never put credentials in it.
4. Ensure repository secret `FIGMA_FILE_KEY` is configured for the isolated
   image scan. No PR job receives it.
5. Set repository variable `SITES_PREVIEW_ENABLED` to `true`. Open or update an
   eligible application PR; its successful Bevy CI run supplies the preview
   artifact. The publisher uses that run's current PR head and artifact digest.

The initial configuration allows three simultaneous previews, each with 2 vCPU,
8 GiB memory and 50 GiB ephemeral storage. Further PRs queue independently and
are retried by the publisher's half-hour schedule. A ready preview expires after
three days without a new deployed revision. Closing the PR or converting it to
draft triggers cleanup. AWS expiry also works independently of GitHub. Resource
deletion may take several minutes; the slot remains occupied until it completes.

Scheduled retries consider the latest 100 successful PR workflow runs whose
artifacts remain available. When a PR falls outside that window, or its artifact
has expired, rerun its producer or update the PR. A failed current build leaves
the previous ready link labelled with its actual revision. An expired same
revision is not automatically recreated.

## Checks

```sh
python3 -m unittest discover -s tooling/tests -p test_sites_preview.py -v
python3 -m unittest discover -s infra/gateway/tests -v
```

After the infrastructure/settings are applied, use two eligible PRs to verify:

1. Their links have different CloudFront origins and each homepage reports its
   own tested revision.
2. Each `/content/status` reports the same revision as its website.
3. Home, `/shop`, `/events` and `/create` load; catalogue-dependent flows work
   after the mirrors are ready. Record any integration that still needs separate
   preview credentials rather than marking it verified.
4. A new successful build updates only its own PR's link and backend.
5. Closing a PR removes its task, origin and temporary state. Expiry removes an
   untouched preview even when GitHub publication is disabled.
6. A website-only change reuses Explorer; an engine-input change imports its
   matching build.

For a failed preview, inspect **Website PR previews** and its CloudFormation
stack events. No ready link is posted after an artifact mismatch, failed scan,
stale head, exhausted resource budget or failed public revision check. The
architecture and trust boundaries are recorded in the
[preview decision](adr/2026-12-11-website-pr-previews.md).
