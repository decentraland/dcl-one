# Dispatch Bevy PR benchmarks to the existing fleet through GitHub Apps

- Status: Accepted
- Date: 2026-12-02

## Decision

The private benchmark repository owns laptop registration, scheduling and measurement. When
remote PR benchmarking is enabled, dcl-one delivers an eligible PR revision through GitHub
Actions workflow dispatch. The existing laptop registrations serialize measurements on each
machine.

A GitHub-hosted job on dcl-one's default branch identifies an open, same-repository PR and a
successful Explorer CI run with its web artifact. A reviewer approves the exact PR head SHA in
the protected `performance-testing-dispatch` environment. The job checks the run, PR head and
artifact again before minting the dispatch App token. The dispatch contains the PR number and
approved head SHA. The private workflow resolves its own artifacts for that revision.

The `dcl-perf-dispatch` App has Actions write access to `decentraland/performance-testing`.
The `dcl-perf-results` App has Actions read and pull requests write access to `decentraland/dcl-one`.
Hosted jobs use the results App in the private repository's `dcl-one-results` environment and
mirror the inputs so the laptops can use read-only credentials scoped to their benchmark job.
A separate hosted job publishes results without executing downloaded binaries.

## Rollout

Remote dispatch is opt-in. In remote mode, CI builds optimized PR web artifacts and the direct
dcl-one workflow leaves PR status to the remote benchmark. The pilot measures one PR against
main on one laptop. An existing optimized `pull_request` CI artifact permits a manual private
pilot while dispatch is off. For a pilot through dcl-one, enable the flag after both workflows
are merged and the environment protections are in place, build the PR with the merged workflow
and approve its exact head. Further approvals depend on the pilot producing a report and updating
the existing PR status comment. See the [benchmark guide][guide] for setup and rollback.

[guide]: ../../rendering/bevy-explorer/docs/guidelines/benchmark.md#remote-pr-benchmarking
