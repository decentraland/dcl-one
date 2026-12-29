# Comms and multiplayer design (catalyst-comms)

Read `docs/comms/comms-crate.md` before placing a comms, worlds, storage,
scene-host or Pulse responsibility, and `docs/comms/implementation-pipeline.md`
before planning, dispatching or merging work.

## Rules

- Update root `AGENTS.md` "Ownership", with any comms ownership file it names, and `docs/comms/comms-crate.md` in the change that moves a comms responsibility or changes what runs where; describe the change in the report using the architecture model schema, and keep accepted, public architectural decisions in root `docs/adr/`.
- Write secrets, internal hostnames and personal data as placeholders.
- Security reports and the optional `comms-security-reviewer` definition stay in the private review workspace. Never copy security findings into tracked files.
- Never use Hammurabi as a reference for behaviour, limits or design; the scene runtime source is the Bevy engine.
- Re-verify a pinned `file:line` at the target revision before citing it.
- Return evidence in the task report per `docs/comms/README.md`. Keep ledger exports, run logs, rendered pages and their builders outside this public tree.
- When a change establishes an architectural choice, record its decision in the task report using `docs/comms/agents/architecture/schema.md`. Only the user's verdict changes acceptance; record `decided_by`.
- Put helpers other crates' tests use behind a `test-support` feature.
- Catalyst code must pass clippy with no warnings, with and without the `ts` feature: `cd services/catalyst && cargo clippy --workspace --all-targets -- -D warnings`, then again with `--features catalyst/ts`. Every `#[allow]`/`#[expect]` carries a `reason`.
- Catalyst code must be formatted with rustfmt; from the repository root, `bash tooling/dev-fmt.sh --check` (`tooling/dev-fmt.sh` to apply). It formats the workspace members, not the vendored `library/vendor/rusty_enet`.
- Catalyst dependencies must pass cargo-deny (`deny.toml`; give every ignored advisory a reason). From the repository root, run the commands at the top of `deny.toml`; they take cargo-deny from the flake's nixpkgs, as CI does.
- A change to the statistics reader or what feeds it (a view, index or cache that the statistics routes, the realm routes, the presence archive or their metrics read) that claims to leave those surfaces unchanged carries a "Public surface before/after" table in its PR description, made with `scripts/public-surface-diff.py` as [docs/public-surface-diff.md](docs/public-surface-diff.md) describes; a surface the script does not drive needs its own proof there.

Comms pipeline roles (`.claude/agents/`; start the session here): `comms-architect`,
`comms-ci-engineer` (`build`, `gate`, `audit`, `release`), `divergence-analyst`.
Record schemas are in `docs/comms/agents/<area>/schema.md`; working reports belong in root `.agent-work/`.

For a service or fleet reliability review, give the coordinating session the
[service-reliability-reviewer](.claude/agents/service-reliability-reviewer.md)
role, the tracking issue and the application revision.

For [upstream-removal-specialist](.claude/agents/upstream-removal-specialist.md),
specify removal or independent review, the content source, the target revision
and the deployment profile. Include any known manual migration list. Pending
imports do not block isolation.

For a worker service, give the session the
[worker-service-implementer](.claude/agents/worker-service-implementer.md) role.
