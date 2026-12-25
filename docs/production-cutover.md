# Production cutover in one write freeze

Use this runbook to replace a production environment with a DCL-One deployment
while users lose write access **once**. It orders the work.
[Copying production data](data-migration.md) holds the commands, the limits of
each source and the checks it refers to.

The rule behind every step: **the target opens to users once, after everything
is loaded and checked.** Whatever can run before the freeze runs before it.
Nothing is discovered, decided or reviewed for the first time during it.

## Why earlier cutovers needed several pauses

A test-environment migration took four days and paused target writes six times,
three of them for Builder alone. Each cause has a rule here.

| What happened | Rule |
| --- | --- |
| Writes opened "for validation" while imports were pending. Every later source needed another pause, and local edits had to be reconciled. | Test on a clone. The real target stays closed until acceptance. |
| Each source was frozen, captured and loaded on its own date. | One freeze and one load for all sources. |
| Snapshots loaded early went stale. Catch-up runs do not carry upstream deletions, and Builder needs a full pass. | Load SQL rows into the real target once, from the frozen source. |
| Missing files, unlinked moderation records and rejected entities were found during the load and waited for a decision. | Rehearse on real data. Every exception has a written decision before the freeze. |
| Reward writers and the payment guard needed source changes, a queue drain and a 24-hour wait. | Deploy the source's off switches early. Stop checkout more than 24 hours ahead. |
| Reopening waited for review. One reopening merged early and cancelled a window. | Approve the opening change beforehand, keep it in draft, and check live state instead of the change's status. |
| Map, bids, curation, item registry, bundle conversion, profile pictures and scene services were found off after opening. | Pass the [readiness gate](#2-pass-the-readiness-gate) on every service before the freeze. |
| Copying files through the serving API made its storage checks time out. | Copy in bulk while the target serves nobody. |

## The sequence

| Stage | Users affected | Ends when |
| --- | --- | --- |
| 1. Warm the target | No | Files, content and chain data are in place and catching up |
| 2. Readiness gate | No | Every service is green on the clone, with no open decision |
| 3. Rehearse twice | No | The second run needs no edits and gives the freeze its time budget |
| 4. Freeze, load, check, switch, open | **Yes, once** | All write planes are open on the target |
| 5. Afterwards | No | Old writers are retired and the recovery window has passed |

## 1. Warm the target

Start the target with all six write planes, read-through, content-history
pruning, storage collection and external deliveries **off**, and keep them off
until stage 4. Run only the workers named here. Restrict access to operators.

**Settle these before the first start.** They are cheap now and slow later.

- **Encryption key.** World Storage values load only under the source's
  `ENCRYPTION_KEY`. A target that has never stored an encrypted value can start
  with that key. Otherwise the values need a reviewed re-encryption step. Never
  replace the key of a target that already holds encrypted rows.
- **Final public URLs.** Configure the production hostnames and certificates now,
  including every service subdomain that clients still call. The switch
  then only changes DNS.
- **Rejected content.** Set `RETRY_FAILED_PRUNE_TTL_DAYS` to outlast the project.
  The default prune can delete the evidence before anyone reviews it.
- **Third parties.** Blank the forum, Slack, newsletter, email, payment and relay
  settings on every process that runs `serve`, until stage 4.
- **Blocked World names, World limits, moderators and operators.** Export the
  source's effective values and get the operator list approved.

**Then copy or build everything that needs no freeze.** Start with the largest.

| Data | How | Ready when |
| --- | --- | --- |
| Builder, Worlds and Camera files, Shop pictures | [`blobs`](data-migration.md#2-copy-files-that-must-precede-rows) from a job inside the target network. Repeat it: later passes copy only what is new. | Missing keys are listed and decided |
| Badge art, community pictures, event posters | Stage them in a local directory. Their copiers need the rows, so they run in the freeze with `--from-dir`. | Staged files match the rehearsal's references |
| Genesis content and profiles | [Content sync](data-migration.md#3-copy-genesis-content-before-dependent-database-imports), left running from its saved cursor | Required scenes present, rejections decided |
| Chain and catalogue indexes | Index worker with every index the services read, including bids, curation committee, third-party registry, LAND and rentals | Each cursor has full history, is folded to its last block and has no quarantine |
| Asset bundles | Fill the target's bundle store ([local registry reads](adr/2026-12-25-registry-local-reads.md)) and enable its converter | Every active entity that is complete at the source is stored |
| Profile pictures | Copy the active profiles' pictures | Every picture the source has is stored |
| Lists, flags and denylists | Configured mirrors | Stored values match the source |

A full index walk can take hours per network. Do not deploy a release over its
first publication.

**Do not load SQL rows into the real target in this stage.** Loading them only
once, in the freeze, removes catch-up runs, deletion reconciliation and
Builder's start-over. If the rehearsal shows that one source cannot fit in the
freeze, preload **only that source** and follow its
[repeat-run rules](data-migration.md#repeat-runs-deltas-and-full-reads),
including a check for rows deleted upstream.

## 2. Pass the readiness gate

Restore the warmed database into a separate instance with its own file storage,
and load the latest source snapshots. Decide early how the clone reads the
Builder files, the largest tree. QA and all signed-write tests use **this clone**. Compare it with the source, service by service.

A service is green when its rows, files, reads, one allowed write, one denied
write and its jobs work on the clone. HTTP 200 alone is not evidence. A page
server can answer 200 for any path.

| Service | Freeze these source writers | Known blocker to clear first |
| --- | --- | --- |
| Social, communities | API, and every consumer of the shared queues | None in earlier runs |
| Referrals | Login consumer, API, reads that update viewed counts | A deployed source switch, plus the [Redis day merge](../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state) |
| Events, Places | API and schedulers | Records created or deleted during the copy |
| Notifications | Producers and email workers | No undelivered message may be sent twice |
| Badges | Processor | [Processor positions](../tooling/migration/sources/badges/MAPPING.md#processor-cutover) captured when it stops |
| Worlds, World Storage | Deployments, settings and scene storage | Blocked names, limits and encryption key |
| Scene moderation | Gatekeeper | The import refuses the whole step on one unlinked record. Scene owners must resolve each one |
| Builder | API and uploads | Missing files, unnamed items, cheques without a collection |
| Camera Reel | Uploads and deletions | Old photo URLs, file types and visibility |
| Rentals, Marketplace, favorites | API and signed-order intake | Expired or foreign-chain orders. Indexes current on every network |
| Shop | API and treasury jobs | Open refills or treasury movements |
| Credits | Checkout, callbacks, App Store, support tools. **Keep its chain processor running** | [Expired and pending payment intents](../tooling/migration/sources/credits-server/MAPPING.md#verify-expired-usd-intents) |
| Genesis content | None. Sync follows it through the switch | Rejected entities. Decide when peers stop being followed |
| Registry, bundles, pictures, map | None | Native reads equal the source for every active entity |

Also record a decision for:

- **Services outside DCL-One.** List every source database, queue subscriber
  and hostname. Each is imported, kept running elsewhere or retired. Services
  that stay must still reach what they call after the switch, and must not
  depend on the account being closed.
- **Upstreams.** List every setting that still names the source environment,
  including the defaults of `NODE_POSTURE=mirror`, which name hosts the target may
  take over. After the switch such a setting makes the target read itself. Each one
  needs an empty value, a replacement or an owner who keeps the host running.
- **Asset-bundle conversion.** The converter must accept the target and stop
  treating its entities as owned by the old content server, or it refuses them
  once the hostname moves.
- **Exceptions.** Keep one private register with each record or file that will not move,
  its reason, who accepted it and where it is archived.

**Do not schedule the freeze while a service is red or an exception has no decision.**

## 3. Rehearse the freeze twice

Rehearse on a fresh clone with the same release, importer image, scripts and
people as the real run. Follow stage 4 from the first command to the last,
except for DNS and stopping the source.

1. **First run:** find what fails. Add every manual fix to the script or
   the exception register.
2. **Second run:** from a new clone and new source snapshots, with **no edits**.
   Record the time of every step, the comparison included.

Set the announced freeze from the second run, plus time to fall back. Fix a slow
step in the tool before the date.

Run the comparison of stage 4 right after the load, before anything else writes
to the clone. Explain every table that differs in the exception register. In the freeze,
only those tables may differ, in the same columns.

Rehearse the abort as well: reopen the source from every step before the opening.
Measure a point-in-time restore of the database.

**Go only if** the second run was clean, the exception register is closed, the
restore works, the release is pinned with automatic releases off, and an
operator, a reviewer and an owner for payments are available throughout.

## 4. Freeze, load, check, switch, open

**The day before.** Stop Credits checkout more than 24 hours ahead. The import
refuses orders started in the last 24 hours. Lower the DNS TTL. Run the file
copies again. Confirm that the opening change is approved, still in draft and
renders against the pinned release.

**In the freeze:**

1. **Drain.** Stop new login deliveries to the referral consumer and wait until
   its queue has no visible, delayed or in-flight messages. Other traffic on
   a shared queue continues. Then stop the consumer.
2. **Freeze every source at once.** Put the source in maintenance and stop its
   writers and callbacks. As a backstop, set each service's database role to
   read-only by default and end its open sessions. A session can override that
   default, so it does not replace stopping the writers. Exclude the Credits
   chain processor, which must keep advancing.
3. **Prove the freeze.** Take [fingerprints](../tooling/migration/README.md#checking-an-import)
   twice, some minutes apart. A difference means that a writer is still running,
   unless the rehearsal showed that the step's extract depends on the clock.

   ```sh
   python3 tooling/migration/migrate.py fingerprint social-service-ea events notifications-workers badges signatures-server places worlds-content-server comms-gatekeeper world-storage-service builder-server camera-reel-service marketplace-server marketplace-favorites-server shop-server > "$FINGERPRINTS_FILE"
   ```

   Credits is left out because its chain processor keeps running. Check that
   its API, callbacks and checkout are stopped.
4. **Fix the inputs.** Record the target's recovery point and take the final
   snapshots, including the referral days in Redis. Confirm on every target
   replica that `GET /writes` reports all six planes closed.
5. **Copy the last files** with the same `blobs` commands.
6. **Load everything** with the environment and arguments used in the rehearsal,
   including the node's storage settings, `FORUM_URL` and the Camera and Credits
   variables. Name the sources, so that an unset connection stops the run:

   ```sh
   python3 tooling/migration/migrate.py run social-service-ea events notifications-workers badges signatures-server places worlds-content-server comms-gatekeeper world-storage-service builder-server camera-reel-service --worlds-blocked-names "$WORLD_BLOCKED_NAMES_FILE" --target-worlds-blocked-names "$TARGET_WORLD_BLOCKED_NAMES_FILE"
   python3 tooling/migration/migrate.py run marketplace-server marketplace-favorites-server shop-server
   python3 tooling/migration/migrate.py run credits-server --verify-credit-expiries 137
   python3 tooling/migration/migrate.py status
   ```

   Add `referral-server` only if a separate historical database was verified.
   If a run stops, resume it. Do not add `--restart` or start over without
   finding the cause.
7. **Compare before anything else writes.** Load each source again without
   keeping it, and require equal tables except for those registered in the rehearsal:

   ```sh
   for source in social-service-ea events notifications-workers badges signatures-server places worlds-content-server comms-gatekeeper world-storage-service builder-server marketplace-server marketplace-favorites-server shop-server; do
     python3 tooling/migration/migrate.py run "$source" --dry-run --compare --worlds-blocked-names "$WORLD_BLOCKED_NAMES_FILE" --target-worlds-blocked-names "$TARGET_WORLD_BLOCKED_NAMES_FILE" || echo "$source differs or failed"
   done
   ```

   Take the fingerprints once more and compare them with step 3. The comparison
   does not cover Camera, Credits balances or the rows a load skips. Check
   those with their mapping's queries and the skip notices of the load.
8. **Finish the data.** Merge the Redis login days, copy badge art, community
   pictures and posters from their staged directories, and apply World limits
   and moderators. Then run every `blobs --verify`, reconcile balances and run the
   clone's parity suite against the target.
9. **Switch DNS** with writes still closed. Repeat the read checks through the
   production hostname, from outside the network.
10. **Open once.** Merge the approved change, which opens the six planes and
    restores jobs and integrations. First check that no old delivery or reward is queued.
    Then check `GET /writes` on every replica and through the gateway, and make one
    real write per service.

**Until step 10, aborting is simple:** point DNS back, restart the source's
writers and keep the target closed. **After step 10 the target holds new user
data.** Fix forward. Returning to the source then needs a reconciliation plan.

### Who does what

Name one person per row, and a substitute, before the second rehearsal.

| Role | Decides or does |
| --- | --- |
| Lead | Calls each step, keeps the log, decides to go on or abort |
| Source operator | Stops and restarts the source's writers, queues and callbacks |
| Importer operator | Runs the commands and reads the comparisons |
| Reviewer | Merges the approved change after checking live state |
| Payments owner | Accepts Credits, Shop and rental balances |
| QA | Runs the parity suite and the first real writes |

### Log of the freeze

Keep it in private. For each step write the planned and real time, who ran it,
its result and the link to its output. Abort when a step passes the
time limit set from the rehearsal, a table differs without a registered reason, a
fingerprint changes or a balance does not reconcile.

## 5. Afterwards

- Keep the source read-only, never accepting writes, for the recovery window.
- Convert, publish and view one real scene and one real item end to end.
- Watch duplicate notices, payments, index delay and failed deployments.
- Move or archive what other services still read from the old account. Close
  the account last.
- Remove staging databases, temporary roles and private exports.

## Tool changes that would shorten the freeze

These do not exist yet. Until they do, the rehearsal scripts must cover them.

| Change | What it removes |
| --- | --- |
| A reviewed exception file for scene moderation | A partial load outside the importer when one record has no link |
| A command that merges referral days from a private export | A one-off script on live reward data |
| One parity suite that takes two hostnames | Gaps found by users after opening |
