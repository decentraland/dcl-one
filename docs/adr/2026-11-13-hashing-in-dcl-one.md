# ADR: Hashing in `library/hashing`

- Status: Accepted
- Date: 2026-11-13
- Updated: 2026-12-08

`library/hashing` owns `@dcl/hashing`. Its only runtime dependency is `@noble/hashes`; CID text, dag-pb and UnixFS encoding are implemented here. The [README](../../library/hashing/README.md) defines the public API, compatibility, input semantics, performance and tests. The exports map provides the root, `./node`, `./ADR32` and `./ADR62`, with declarations; ADR-32 and root exports include `sortKeys` and `compareStrings`.

The SDK pnpm workspace includes the local package and overrides every `@dcl/hashing` dependency with `workspace:*`. This covers the transitive dependency of `dcl-catalyst-client`. The Explorer's bridge and movement scenes reach the package only through the in-tree SDK commands they link. A resolution check at the SDK's install (`tooling/check-local-hashing.mjs`) verifies both callers, SDK commands and the catalyst client, load this implementation.

SDK installation builds protocol and hashing before compiling SDK commands. `make prepare` replaces local protocol/hashing links with caller-supplied `PROTOCOL_VERSION` and `HASHING_VERSION`; Missing versions fail packaging. `sdk.yml` gives `make prepare` the `@dcl/hashing` version already on npm that returns the same `hashV1` as this library, the one function SDK commands uses, so the SDK publishes without a hashing release. The hashing package remains private until published from this repository; once the library changes `hashV1`, a release publishes it first and the pin moves to that version. `make prepare` does not look the version up on npm.

CommonJS loading of ESM dependencies requires Node ≥22.12; SDK commands declares that minimum. Incremental compiler state stays in `node_modules/.cache`. `structure.yml` runs hash vectors, seeded properties and export-consumer tests.
