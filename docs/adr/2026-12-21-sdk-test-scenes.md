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
identifies the exact SDK snapshot. For a scene-only edit, the active entity
supplies the previous SDK pin. New scenes without an accompanying SDK change
use the checked-in version.

Each deployed entity identifies the source revision, scene and SDK. Keep
parcel assignments stable. A replacement must match the whole footprint of
the same example. Removals and moves need separate World administration.
Only the deployment step receives the signing key. A failed scene job can
run again without publishing packages or replacing other examples.
