# Generated-file transfer

This procedure prepares an offline copy of an explicitly inventoried set of
generated files. It does not discover production buckets, convert scenes, change
production settings or establish that every historical file exists. Database and
content-blob imports use [the existing migration tools](../tooling/migration/README.md).

## Supported readers and transfer paths

| Family | Source and producer key | Reader and destination | Supported transfer |
| --- | --- | --- | --- |
| Asset bundles and scene source files | Converter object store behind `ABGEN_UPSTREAM_AB_CDN`; preserve `v<number>/assets/<file>`, `v<number>/<entity>/<file>`, versioned platform-suffixed bundle names, and `LOD/<path>` | `/ab-cdn/<key>`; durable `ASSET_BUNDLES_DIR/<key>` | Supplied export plus `generated_files.py copy`; read-through publication also exists in a binary with the durable-publication capability |
| Conversion manifests | Same store, `manifest/<entity>_<platform>.json`; mutable, with an explicit `exitCode`, `version` and `files` | `/ab-cdn/manifest/<entity>_<platform>.json`; `ASSET_BUNDLES_DIR/manifest/<entity>_<platform>.json` | Offline copy after inventoried dependencies; a capable reader also completes dependencies when it fetches a new successful manifest |
| Images within an admitted bundle key | Same export, for example `v<number>/<entity>/<file>.png`; retain the original name | The bundle reader admits PNG/JPEG names; same durable bundle namespace | Copy only images actually named by the approved inventory; do not manufacture screenshot names |
| Standalone generated screenshots | No separate generated-screenshot store or reader is established by the bundle/imposter reader code | Source bucket, producer key, destination and required coverage remain **unverified** | Obtain a source-owner inventory and identify its actual reader before treating these as required or adding a namespace; Camera reel photos and event posters have separate import paths |
| Completed imposter archives | Renderer/CDN export; `realms/<encoded-realm>/<level>/<x>,<y>.<crc>.zip` | `/bvimposters/imposters/realms/<realm>/<level>/<x>,<y>.<crc>.zip`; `IMPOSTERS_DIR/realms/<encoded-realm>/<level>/<x>,<y>.<crc>.zip` | Supplied ZIP export plus offline copy and verification |
| Renderer imposter cache | One explicitly identified realm's `<level>/<x>,<y>-spec.json`, `.boimp` and `-floor.boimp` | The same realm-scoped durable imposter namespace | Existing `catalyst bvimposters seed` with `--imposters-dir` and `--realm`; inventory and verify the resulting archives separately |

The bundle reader's admitted paths and MIME types are in
[`ab_cdn.rs`](../services/catalyst/explore/src/api/ab_cdn.rs); imposter request keys
and upstream URL construction are in
[`key.rs`](../services/catalyst/explore/src/imposters/key.rs) and
[`imposters/mod.rs`](../services/catalyst/explore/src/imposters/mod.rs).
The converter's [published key list](https://github.com/decentraland/abgen/blob/c209271633e112c791b5912fc55d05fc70a801a3/lambda/README.md#cdn-key-layout-mirrors-prod-exactly)
also names families outside this reader's admitted prefixes, including `bevy/`
and satellite records. This tool refuses such keys; this procedure does not
claim coverage of those other consumers or stores.

Production bucket names, complete object listings, screenshot coverage and the
realm provenance of existing realm-free caches are not supplied by this tree.
They remain unverified until the source owners provide them. The configured
CDN origin is a serving address, not evidence of a complete bucket inventory.
No hypothetical historical archive is a confirmed omission.

## Prerequisites

- Python 3.11+ on a POSIX host with hard links, atomic directory operations and
  file/directory `fsync`. This is an offline operator tool, not a Windows utility.
- An immutable source export, an approved scope, and a source-owner inventory
  covering every required object in that scope. Preserve source store identity,
  source object version IDs, capture time, excluded families and realm provenance
  in private export records. Never commit those records or credentials.
- A destination binary with `ASSET_BUNDLES_DIR`, `IMPOSTERS_DIR`, durable bundle
  manifest completion and realm-scoped imposter reads. These capabilities are
  prerequisites from [the storage change](https://github.com/decentraland/dcl-one/pull/3643),
  which must be checked for integration before activation; this transfer tool
  does not implement them. Merely enabling the settings does not promote objects
  already in a local cache. The durable seeding flags below also need that binary.
- Provision and independently verify the intended durable mounts, identity,
  permissions, available bytes/inodes, backup and restore. Absolute directories
  do not prove persistence. Follow the [node-volume decision](adr/2026-11-24-node-volume-layout.md).
  Shared-filesystem recovery and mounted process-replacement acceptance remain
  infrastructure prerequisites. The [gateway mount change](https://github.com/decentraland/dcl-one/pull/3642)
  concerns direct content delivery; it is not a bundle/imposter importer or a
  substitute for mounted acceptance.
- Stop **all** destination publication writers, repair/retirement commands and
  collectors, including other replicas, for copying. Keep the source export
  immutable. Use operator-owned directories with no concurrent path changes.
  Never point at a live production publication root for a rehearsal.
- Source export, bundle publication and imposter publication directories must
  be separate, nonoverlapping trees, outside evictable local caches. The tool
  refuses symbolic links and never deletes or replaces an existing destination
  key. A manifest conflict requires a fresh destination or explicit operator
  reconciliation while stopped, retaining the earlier publication for rollback.

## Obtain a consistent export and inventory

Freeze source writers while taking the authoritative listing and export, or use
version-pinned objects from a source snapshot whose consistency the source owner
can establish. An S3 listing taken while writers run is not an atomic snapshot.
ETags, especially multipart ETags, are not SHA-256 checksums. For an identified
versioned object, an operator with read-only source credentials can export it as:

```sh
aws s3api get-object --bucket "$SOURCE_BUCKET" --key "$PRODUCER_KEY" \
  --version-id "$SOURCE_VERSION_ID" "$EXPORT_FILE"
```

Supply those values from the private inventory, repeat for its required objects,
and preserve the listing and version metadata with the export. A nonversioned
store requires a writer freeze or a consistent filesystem snapshot. Export exact
reader bytes, without changing names, decompressing bundles, rewriting platforms
or substituting newly generated files. Resolve content-encoding differences with
the source owner before checksumming; a gzipped JSON transport body is not the
plain JSON the publication reader expects.

For each successful conversion manifest, export its exact bytes and every listed
file from the **same snapshot**. Its numeric version lane must stay unchanged.
Each file must be inventoried at either `<version>/assets/<file>` or
`<version>/<entity>/<file>`. Do not mix a newer manifest with an older dependency
set. Only explicit exit codes 0 and 12 are accepted; failure or malformed manifests
are reported as errors rather than silently published or counted complete.
This does not change the runtime reader's treatment of failure manifests.

An inventory is a JSON object with `schema_version: 1`, a nonempty `snapshot`
identifier, a nonempty `scope` description and a nonempty `entries` array. Each
entry contains:

- `family`: `asset-bundles` or `imposters`;
- `key`: exact destination-relative producer key;
- `source`: export-relative filename; it may differ from the destination key;
- `size`: exact positive byte length;
- `sha256`: lowercase SHA-256 of those exact bytes;
- `realm`: required for imposters, the original, unencoded realm identity.

Imposter keys encode the realm once as a filesystem segment. For example,
`https://realm.example.test/main` becomes
`realms/https%3A%2F%2Frealm.example.test%2Fmain/0/0,0.7.zip`.
HTTP requests encode that segment again. Coordinates alone never establish a
realm. ZIPs must contain the matching spec and both `.boimp` members, use stored
members and have a spec CRC matching the key. They are checked without extraction.

If the source owner supplies a selection document with the same fields except
`size` and `sha256`, checksum its frozen export as follows. This constructs an
inventory of the **selected** files, not an assertion that the selection is complete:

```sh
python3 - <<'PY'
import hashlib, json, os
from pathlib import Path
from tooling.migration.generated_files import checked_path, open_regular
selection = json.loads(Path(os.environ['TRANSFER_SELECTION']).read_text())
root = Path(os.environ['EXPORT_DIR'])
assert root.is_absolute() and root.is_dir()
for entry in selection['entries']:
    path = checked_path(root, entry['source'])
    with open_regular(path) as stream:
        entry['size'] = os.fstat(stream.fileno()).st_size
        entry['sha256'] = hashlib.file_digest(stream, 'sha256').hexdigest()
with Path(os.environ['TRANSFER_INVENTORY']).open('x') as output:
    json.dump(selection, output, indent=2)
PY
```

Retain the inventory checksum and scope approval outside the destination. A sample
of requested files demonstrates only that sample. Compare the full approved
selection against the source listing before accepting completeness.

## Offline copy and verification

Set `EXPORT_DIR`, `TRANSFER_INVENTORY`, `ASSET_BUNDLES_DIR` and `IMPOSTERS_DIR`
to the approved absolute paths. Provision the publication roots separately under
the destination's deployment procedure. From the repository root:

```sh
python3 tooling/migration/generated_files.py copy --offline \
  --inventory "$TRANSFER_INVENTORY" --from-dir "$EXPORT_DIR" \
  --asset-bundles-dir "$ASSET_BUNDLES_DIR" --imposters-dir "$IMPOSTERS_DIR"

python3 tooling/migration/generated_files.py verify \
  --inventory "$TRANSFER_INVENTORY" \
  --asset-bundles-dir "$ASSET_BUNDLES_DIR" --imposters-dir "$IMPOSTERS_DIR"
```

The tool streams and checks copied bytes, syncs a temporary sibling, and creates
the final name without replacing an occupied key. It checks the landed bytes
against the inventory again. Manifests are copied last, only after all required
files passed. Every dependency must be represented in the inventory; an unrelated
file already at the destination does not satisfy an omitted inventory record.
Duplicate destination keys are refused, including identical duplicates that
could otherwise conceal conflicting source selections.

Every run prints a JSON report with the snapshot, scope, required and verified
counts, and per-key errors. A nonempty error list exits 1; command misuse exits 2.
Accept only exit 0 with `verified == required`. Omissions, wrong bytes, conflicting
keys and incomplete manifests fail. `verify` needs no source export. It verifies
only inventoried files; extra destination objects are neither removed nor certified.

Re-run the identical copy command after interruption. Completed identical keys
are verified and kept. Failed copies never expose partial keys. An abrupt process
kill can leave hidden `.transfer-*` temporary siblings, which are never served;
after stopping every transfer process, remove only the recorded transfer's
abandoned siblings. Do not delete another publisher's temporary files or claims.
Do not use this copier to repair a corrupt occupied key: retain the evidence and
use the storage owner's repair procedure or a fresh destination.

For a renderer cache, reuse its existing seeder instead of introducing another
cache-to-ZIP converter:

```sh
catalyst bvimposters seed "$REALM_CACHE_DIR" \
  --imposters-dir "$IMPOSTERS_DIR" --realm "$SOURCE_REALM"
```

Require a complete source spec listing, inspect `incomplete`, `crc0` and `skipped`,
and compare the resulting durable archives against an approved ZIP inventory with
`generated_files.py verify`. The seeder's exit status and `skipped` count alone do
not prove completeness or that an occupied archive has the expected bytes. A
renderer cache's realm must come from the source/deployment records, never a guess.

## Serving and restore acceptance

On a rehearsal deployment with the capable binary and actual intended mounts:

1. Configure both publication roots. Enable the bundle route with
   `AB_CDN_ENABLED=true`; set `ABGEN_UPSTREAM_AB_CDN` and
   `BVIMPOSTERS_UPSTREAM_URL` explicitly empty, and
   `BVIMPOSTERS_BAKE_ENABLED=false`. Disable other conversion workers. Confirm
   effective settings rather than relying on posture defaults. Deny source-store
   egress during this acceptance run, so an upstream hit cannot mask an omission.
2. Run destination byte acceptance using the origin serving that node:

   ```sh
   python3 tooling/migration/generated_files.py verify-http \
     --inventory "$TRANSFER_INVENTORY" --base-url "$DESTINATION_ORIGIN"
   ```

   Require exit 0 and every required object verified. Redirects, changed response
   encodings, missing dependencies and wrong bytes fail. This checks web delivery;
   it cannot itself inspect effective settings or prove egress is disabled.
3. Exercise the application's local cache eviction on disposable local storage,
   then replace the process/container with a fresh local root and the same durable
   mounts. Repeat filesystem and HTTP verification. Include identical tile keys
   in two realms with different bytes; both must retain their own bytes.
4. Restore the publication roots and inventory to fresh mounted storage and repeat
   both checks with source access and generation still disabled. Check application
   readiness, gateway authorization, mount identity and cleanup isolation separately.
   No generated-file namespace grants access to private content or report evidence.
5. Retain the unchanged source snapshot, inventory, checksums, previous deployment
   configuration and previous publication roots through the rollback window.
   Rollback selects those retained roots under the deployment procedure; this tool
   never deletes the source, changes mounts or reconciles source-side deletions.

Focused automated checks:

```sh
python3 -m unittest discover -s tooling/tests -p test_generated_files.py -v
```

These use synthetic files to exercise interruption/retry, missing/corrupt files,
conflicts, manifest dependencies, distinct realms, source-independent verification,
and the HTTP verifier across static-server process replacement. A static server
does not establish Catalyst routing, cache eviction or physical mount durability.
Those application and mounted restore checks require the capable binary and the
rehearsal deployment above. Production transfer, full archival coverage and restore
readiness are unverified until their own inventories and acceptance evidence exist.
