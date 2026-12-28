# Cast media playback alongside the slide track

- Status: Proposed
- Date: 2026-12-17
- Amends the track and timing rules of [Cast client composition](2026-11-20-cast-client-composition.md).

## Context

A viewer may select the first screen share and keep that selection until the track
is muted or unpublished. A composing viewer needs separate video and audio
tracks for a clip embedded in a slide. A linked video that the viewer plays locally
needs a playback position, including for participants who join partway through.

## Proposed decision

Keep the primary API responsible for presenter authority, navigation, presentation
lifetime, playback state and Drive access. Render PPTX parts from memory in the
same bounded pool as PDF. Pass embedded media to the room's existing bot over
its command channel. The bot runs FFprobe and FFmpeg on a local temporary file.

Keep the original `presentation` screen share and mirror the clip onto it.
Publish the clip on `presentation-video` and its sound on `presentation-audio`.
Mute the dedicated video track and restore the slide on the original share
when playback ends. A viewer that joins during playback can then return to slides
regardless of which track it selected.

Allow the source, selected video and playback clock to travel in presentation
state independently of the picture URL. Keep `slide` and `presenterIdentity`
conditional on the configured picture host and a retained slide image.

### External sources and access

Keep the public Drive file-ID URL used by existing viewers. The request carries
no room credential. Any viewer who knows the ID can read the public video
during authorized playback or while an operator explicitly allows the ID.
The operator list is empty by default. Session authorization constrains the
lifetime of a transfer. Proving membership would require a new viewer protocol.
Check each redirect and pin the resolved public address before connecting.

The API may request duration metadata for selected YouTube, Google Drive and
Vimeo sources. Providers see the requested media identifier and server IP.
Never send viewer cookies or session credentials. A provider may block the
probe, or the metadata may lack a duration. In either case treat manual stop,
navigation and session teardown as the normal end controls. The bot decodes
only embedded clips from the local presentation.

## Consequences

One room may now encode two video tracks. Check the capacity budget with
representative media before increasing the concurrency limit. Clients that
only display a screen share can see embedded clips. Playing a provider link
requires client support for the provider. Complex slide effects and custom
fonts can differ from the original presentation.

The slide-only alternative would leave existing viewers showing a still slide
during playback. Sending a deck to an external conversion service would add
an additional recipient for presentation content.
