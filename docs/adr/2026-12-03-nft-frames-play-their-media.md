# NFT frames play their media

- Status: Proposed
- Date: 2026-12-03

## Decision

An `NftShape` draws its token's `image_url` through the image loader at once, then asks what
it holds with a `HEAD` request to an `http` or `https` URL, and swaps the still for what the
`Content-Type` names:

1. `video/*` plays on an engine video player: a `VideoPlayer` the `nft` crate puts on the
   frame's own entity, marked `av::EngineVideo`. It plays looped, at full volume under the
   user's streaming volume, silent outside its scene.
   An engine video never reports state to its scene (`PbVideoEvent`), and it plays under its
   own cap (`av::MAX_ENGINE_VIDEOS`, nearest first), so an NFT never takes the slot of a
   scene's own screen (`AppConfig::max_videos`).
2. `image/gif` is fetched, and so is an `image/webp` whose header (its first 21 bytes, asked
   for as a range and read no further when a host sends the whole body) has the animation flag;
   any other WebP stays a still. The bytes then decide: an animated GIF or WebP is decoded in the
   engine (the `image` crate's decoders), on desktop and on the web alike.
   OpenSea's image CDN serves a GIF token's `.gif` URL as an animated WebP whatever the request
   accepts, so both formats must animate. Each frame shows for its own delay; a delay of 10 ms
   or less shows for 100 ms, as browsers do. Frames are composited to the full canvas and kept
   as RGBA, their longest side at most 512 px and halved while one animation's frames pass
   48 MiB. Below 64 px the animation is drawn as a still image, and while every animation
   together would pass 256 MiB it shows its first frame. The body is read until 32 MiB, whether
   or not the host says how long it is, and an animation whose canvas side is over 4096 px is
   drawn as a still image before any frame is decoded. One with more than 1000 frames, or more
   than 1000 × 512 × 512 canvas pixels to composite over all its frames, is drawn as a still.
   Each URL is downloaded and decoded once, on the IO pool and then the async compute pool,
   whatever number of frames show it, and at most two downloads or decodes run at once. Each
   decoded frame is appended to the animation's one buffer, so the frames are held once, and a
   decode whose frames are all gone stops before its next frame. An animation refused by the
   total budget shows its first frame for as long as a frame shows it; it is not tried again
   when the budget frees. An animation advances only while the camera sees one of the frames
   showing it, and only the four seen nearest the player advance; the others hold their frame.
   Each new frame is copied into the texture they are drawn from and uploaded at a low priority,
   as video frames are.
3. A still GIF or WebP, any other image, a type that is neither image nor video, and a probe
   that fails (a refused `HEAD`, a timeout) keep the still image the loader is drawing. The
   loader draws a GIF as its first frame, under the same canvas limit. A URL that isn't `http`
   or `https`, or doesn't parse, is drawn as a still with no probe.

`animation_url` is never read: a token whose `image_url` is a still shows that still.

## Why

- `nft` depends on `av` and not the reverse, so no crate moves. Reusing `VideoPlayer` keeps one
  playback path (ffmpeg on desktop, the page's `<video>` on the web) with its existing `http(s)`
  restriction, reopen policy and volume rules; the marker removes only what belongs to a
  scene's own player.
- The node's media converter never turns a GIF into a video, and a `<video>` element can't play
  a GIF or an animated WebP, so an animation that plays on both platforms has to be decoded in
  the engine. The 600-frame GIF token of a published scene (100 ms frames) decodes to a 60 s
  loop at 128 px within the per-animation budget.
- A video slot shared with scene screens would let an NFT nearer than a scene's screen stop it,
  with the default of one slot.
- Decoded frames grow with frame count times size; the per-animation halving and the total
  budget bound that memory, and a still is the fallback past either. A token minter controls
  the bytes, so the declared canvas and the body length are bounded before anything is
  allocated for them, and the frame and compositing limits bound the decoding work.
- The total budget is counted once an animation is decoded. Before that, the two load slots
  bound what downloads and decodes hold, and sharing one decode per URL keeps a scene full of
  frames of one token from repeating it.
- Decoding is CPU work, which on the web runs on the async compute workers rather than the
  engine worker.
- The still shows while the `HEAD` request runs, so a slow media host never delays it.
- Each frame change uploads a whole texture, so the number of animations advancing at once is
  capped as the number of videos playing is, and the uploads yield to scene assets.
- The animation is loaded beside the asset pipeline rather than as an asset. Whether a URL
  animates is known only after the `HEAD` request, and a video one is never downloaded, while
  the still must draw through the image loader at once. An asset loader for the same path would
  either replace the still's loader for every NFT, delaying stills behind animation decoding, or
  load the path a second time under another asset type. One entity per URL, related to the
  frames showing it and dropped with the last of them, gives the sharing and the clean-up
  without that.

## Consequences

- Web playback needs the media host to allow cross-origin reads (`<video crossOrigin=anonymous>`
  and a fetch for a GIF or WebP), as still NFT images already do.
- A failed probe keeps the still image, so a host that refuses `HEAD` still shows it.
- An animated GIF or WebP is read twice: by the loader for its still, and by the animation
  download. A still WebP is read once, plus its header. Nothing is remembered once no frame
  shows a URL, so a scene visited again loads its animations again.
- Still images load through the image loader with no size limit of their own.
- Every video NFT gets a player, as every scene video does; the cap decides which play, not
  how many decoders are open.
- The runtime debug panel's NFT frames section (`/nft_media`) counts frames by media kind, the
  engine videos playing against their cap and the animation memory held. The Media player
  section lists engine videos as such and leaves them out of the parcel counts.
