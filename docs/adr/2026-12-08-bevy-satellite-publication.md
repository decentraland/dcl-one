# Publish Genesis City satellite images from Bevy

The shared HUD and Shop can display section tiles as browser images. A scene can become active on a node through either a local deployment or synchronization. The parcel state can also shrink when a scene loses pointers.

The publisher reconciles the complete Genesis City active-scene snapshot from one configured authority. Its version for a section depends on the active scene IDs and footprints that can affect it, nearby terrain occupancy, and the renderer and encoder versions. A windowless Bevy worker draws orthographic level-eight tiles from pinned scenes. It provides local scene state without joining multiplayer or loading a player account. The publisher builds coarser levels, retains completed batches across interruptions, and checks the authority again before advancing the section. A Linux capture container receives only the input job and a writable output directory. The publisher owns the manifest and immutable versions.

Catalyst serves the JPEG pyramid through `/satellite-maps`. Published sections take precedence over the existing KTX2-to-JPEG upstream. Section versions are independent so the first capture and rollback can proceed one section at a time. The publisher keeps retired versions for at least 24 hours after a switch so clients can refresh their manifest. It preserves current and held versions. The existing Unity KTX2 manifest continues to describe the captures available to Unity. Updating its full-detail imagery would require an additional encoded output from the capture.

A scene or asset that fails to load leaves its missing geometry out of the capture. This keeps neighboring parcels up to date. A failed terrain load, render timeout or invalid tile prevents the section from advancing.

[Shared satellite tile format](2026-12-08-shared-satellite-tiles.md) · [Running the publisher](../../infra/containers/README.md#genesis-city-satellite-images)
