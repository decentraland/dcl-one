# SDK feature examples share a World

A public scene API needs an example a creator can run. Keep the source and
parcel assignment in `tooling/sdk-scenes/scenes` with the feature's PR. The
projects share the SDK toolchain and lockfile. Each build stages a standalone
project outside the checkout. The SDK package and the Explorer visual suite
can both change without republishing the examples.

The scene workflow publishes changed projects to a dedicated World on
`dcl.dev`. Repository administrators enable it after configuring the World
and the signing environment. Publication follows a successful SDK release
when the same push changes the SDK or protocol. The release run's artifact
identifies the exact SDK snapshot. If a newer push replaces a waiting
release, the first successful main release containing that change supplies
the pin. The planner matches GitHub Actions push ranges and release runs
by revision. A scene-only edit during that wait uses the same pin and the
latest scene source. Other scene edits keep the active entity's SDK.
New scenes without an accompanying SDK change
use the checked-in version.

Each deployed entity identifies the source revision, scene and SDK. Keep
parcel assignments stable. A replacement must match the whole footprint of
the same example. Removals and moves need separate World administration.
A separate runner stages the project from Git and copies the compiled
entry from the build. It installs the signing CLI from the frozen lockfile.
Only the deployment step receives the signing key. A failed scene job can
run again without publishing packages or replacing other examples.
