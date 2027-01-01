# The bevy fork

bevy-explorer builds bevy from upstream bevy 0.16.1 plus our changes. The repository tracks the
upstream commit and one patch file per change in `rendering/bevy-explorer/patches/bevy`, and
Cargo takes the patched source as a commit of this repository (ADRs:
[patches](../../../../docs/adr/2026-11-14-explorer-sources-as-patches.md),
[commits](../../../../docs/adr/2026-11-15-explorer-patched-sources-as-git-commits.md)). Sixteen
other sources are tracked the same way; this page is about bevy, because that is where
behaviour differs from stock and where a reader who knows bevy will otherwise be wrong. The
collider changes in parry are under [Parry](#parry).

If a change belongs in bevy, make it a patch (see [Changing bevy](#changing-bevy)). Changes marked **throwaway** are 0.16
adaptations of work that is already upstream in a later bevy and are dropped, not ported,
on any migration.

## Web workers and threading (`web-worker` feature)

Stock bevy on wasm is single-threaded on the page's main thread. The fork runs the engine
across workers:

- `bevy::web_worker::start` takes the page's canvas and spawns every worker from one page
  call: the render worker (OffscreenCanvas, wgpu device, render world), the compute workers
  (`ComputeTaskPool`), the async-compute workers (`AsyncComputeTaskPool`) and the engine worker
  (app world, winit event loop). One script serves every role; each worker instantiates the
  module over the page's shared memory and calls bevy's export for its role. `start_render`
  brings the render worker up first so a pipeline cache can warm while the launch screen shows.
- Page functions: JS hooks the engine looks up on `self` are declared in an extern block with
  `#[page_functions]` (`bevy_derive`) and relayed from every worker to the page. Worker console
  output is mirrored to the page and printed only there.
- The render world runs on its own worker (`bevy_render::web_worker`,
  `RenderCreation::WebWorker`, `App::set_finisher`, `PrecreatedSurface`). The app is paced from
  the render worker's animation frames, rendering happens inside the rAF callback, and at most
  two frames are in flight, fenced with mappable buffers.
- `RenderCapabilities`: a main-world resource for limits, features and adapter info. With the
  feature on, no wgpu handle is ever inserted into the main world.
- `WgpuWrapper` on wasm records its creating thread; a value dropped off-thread is parked and
  released on the render thread at `RenderSet::PostCleanup` instead of panicking.
- `bevy_tasks`: the multi-threaded `TaskPool` on the web. Workers join through `run_worker`;
  `Task::split` separates handle from future. `TaskPool::spawn` keeps the single-threaded
  contract (static, non-`Send`, driven by the JS event loop). `AsyncComputeTaskPool::spawn`
  requires `Send` on the web and runs on the async-compute workers. With WASM atomics,
  `wasm-bindgen-futures` can re-poll a self-waking task inline. A CPU loop that awaits
  `yield_now()` can therefore occupy the engine worker for the whole loop. Run CPU-heavy
  work on an async-compute worker or in the scene worker that owns the input.
- `bevy_ecs`: parallel iteration and the multi-threaded executor on the web under the feature.
  The render world's Extract and Render schedules stay single-threaded, since WebGPU objects
  are thread-bound.
- `PipelinedRenderingDiagnosticsPlugin`: per-stage timings of a pipelined frame under
  `pipelined/`, including GPU backlog and animation-frame waits on the web.
- winit is upstream `v0.30.12` plus the series in `rendering/bevy-explorer/patches/winit`, for
  OffscreenCanvas worker windows.
- `wasm_threaded_loader` feature (`bevy_asset`): asset loading on a worker; in-flight loads
  cancel when the last handle drops; `futures-channel` mpsc instead of `async-channel`, whose
  lock lowers to `memory.atomic.wait` and traps on the main thread.

## Depth of field and transparency

- **Transparent focus target.** When a view has depth of field, the main transparent pass gets
  a second `Rg16Float` attachment. Fragments blend `(view_depth, 1, 0, alpha)` into it, so it
  accumulates alpha-weighted depth and coverage, and the DoF shader derives focus depth from
  it. `FragmentOutput` gains the output behind `TRANSPARENT_FOCUS_OUTPUT`. A custom material
  shader that omits it fails pipeline creation on web. Gizmos declare the target with an empty
  write mask. Transmission-reading blend pipelines are included.
- `DepthOfFieldMode::Disabled` keeps the component active with no blur, so the focus target is
  still rendered for passes that read it (the explorer's stars).
- The DoF gather weights each sample by the ratio of its circle of confusion to the gathering
  pixel's, so sharp neighbours don't smear into a blurred pixel. Earlier: distant-only blur and
  alpha blending in the DoF shader.
- `DepthOfField::linear_ramp` mixes the thin-lens circle of confusion (0) with a linear ramp (1)
  from no blur at `focal_distance` to `max_circle_of_confusion_diameter` at `max_depth`. The lens
  reaches most of its blur within a few focal distances, so a far `max_depth` barely changes it;
  scenes' `PBPostProcessing` focus end needs the ramp to mean where the blur is reached.
- Per-asset write ticks in `RenderAssets` so entities respecialize when a prepared asset is
  swapped render-world-only (fallback material to real, deferred mesh re-upload).
- `Transparent3d` sorts by euclidean distance from the camera rather than view-space z.
- Superseded: an "alpha depth write" change (blend materials wrote depth in the main pass,
  `MeshPipelineKey::IN_PREPASS`) that the focus target replaced. The key flag remains.

## GPU upload and render assets

- Byte-budgeted, prioritised per-frame uploads: `RenderAssetTransferPriority`,
  `RenderAssetBytesPerFrame::new_with_priorities`, `request_bytes`. `RenderAssets` keeps the
  previous GPU copy while a re-upload is pending (`get_latest`, `set_stale`), and GPU textures
  are reused across re-uploads.
- Render assets are not removed when the main-world asset changes:
  `Assets::get_mut_bypass_change_detection`, `Mesh::take_gpu_copy`.
- `Material2dPlugin` prepares its materials after `GpuImage`, as `MaterialPlugin` does, so a
  2D material changed in the same frame as its image binds the new texture.
- A re-prepared `GpuImage` reuses the previous texture view only when it reuses the texture;
  a texture without `COPY_DST` is re-created even at an unchanged size.
- **Throwaway** (Bevy 0.19): stock 0.16 creates two clustered lighting buffers per view every
  frame. `prepare_clusters` reuses the view's bindings and clears both lists and counts.
  Each storage buffer keeps its peak capacity and uploads its peak byte count
  every frame until the view is removed, even when fewer lights are visible.
  Drop this patch on upgrade to 0.19 or later, where the Explorer's devices cluster lights on
  the GPU. A 0.19 or 0.20 port cherry-picks
  [upstream #25869](https://github.com/bevyengine/bevy/pull/25869) (`59a4d89f9e`), which reuses
  the buffers of that path. From the release that includes it, drop both. Carry this patch only
  if the port turns GPU clustering off.
- Bloom shares one texture view per mip between its bind groups and render passes.
  Each camera reserves its texture from the pool every frame. It rebuilds the
  views when the texture ID changes.
- **Throwaway** (Bevy 0.18, [upstream #21420](https://github.com/bevyengine/bevy/pull/21420)):
  Each camera reuses its bloom bind groups while the mip views, sampler, uniform
  buffer and both layouts stay the same. The first downsample pass binds the
  current scene texture separately each frame. Drop this patch on upgrade and
  keep the mip view reuse above.
- An image whose size, mip levels, format or data wgpu can't take is dropped with one logged
  warning that names its asset id (`PrepareAssetError::InvalidAsset`), whichever loader made it,
  once it reaches `GpuImage`. Its texture view isn't checked, and a loader can still panic before
  there is an image. Stock bevy panics on one with less data than its size and mip levels need. An
  empty side, too many mip levels, a compressed size that isn't whole blocks, a size over the
  device's limits, pixel data for a format that takes none (24 and 32 bit depth), and a format or
  compressed volume that the device doesn't have are wgpu errors, which end a native process.
  `GpuImage` checks each upload once (`Image::check_upload`, then the device's limits and features,
  which it reads from the device only once) and reads no pixels. A scene material that uses a
  dropped image keeps its loading stand-in; other materials don't draw. After a refused re-upload,
  `RenderAssets::get` still returns the previous texture. A refused image kept only for rendering
  (`RenderAssetUsages::RENDER_WORLD`) has already given up its data: if it changes again with no
  previous texture, it uploads as a blank one.
  Explorer CI runs the upload tests on Linux, on Mesa's software Vulkan driver ("Test texture
  uploads in the patched Bevy"). On a machine with a GPU, run `cargo test --manifest-path
  ../bevy/Cargo.toml -p bevy_render --lib -- --include-ignored texture::gpu_image::tests::`;
  `WGPU_BACKEND` picks the backend.
- `immediate_upload` on `Image`, `Mesh` and font atlases, and as a glTF loader setting, to
  bypass the byte budget.
- **Throwaway**. Drop this patch on upgrade to Bevy 0.19, where `DirtySpecializations`
  replaces `EntitySpecializationTicks` for 3D materials.
  A mesh can become visible with a material added after the `PostUpdate` specialization
  scan. The main, prepass and shadow passes specialize it from the current mesh and material
  until the next scan supplies its first change tick. Only then can they reuse a cached pipeline.
- **Fallback materials**: `ExtendedMaterial` renders its base while the extension's assets
  aren't ready; `ForwardDecalMaterial<B>` is generic over the base; a material extension's
  `alpha_mode` receives the base as input.
- **Throwaway** (Bevy 0.17, upstream #19667). Per-material specialization and queue
  systems read `VisibleMaterialGroups` in visibility order. Main and prepass consumers
  run after `group_visible_materials` in `PrepareMeshes`. Shadow consumers run after
  `group_shadow_materials`, which follows `prepare_lights` in `ManageViews` and uses
  each light view's own caster list. Drop both passes together with type-erased materials.
- **Throwaway** (Bevy 0.17, upstream #19667). The render world prepares the two prepass
  view bind groups once per frame. Their layouts
  depend only on the render device. Each material still specializes its own prepass pipelines.
- Pipeline cache: `PipelineCompilationMode::async_with_handler` with a
  `PipelineCompilationHandler` that is notified as pipelines compile.
- **Skinning, where skins use storage buffers**: the joint matrix buffer holds one world matrix
  per joint entity, shared by every skin that names the joint and written once a frame when
  the joint moves. Slot 0 is the identity. The renderer marks 4 KiB blocks on slot assignment
  and joint movement. Storage-buffer skinning reads one joint input buffer, so each changed
  block is written once; uniform-buffer skinning keeps its existing alternating-buffer path.
  Adjacent blocks share a write. After seven writes the remaining changes share one range,
  bounding the number of writes per upload. Growing the buffers initializes the active buffer
  in full. A second buffer, `SkinUniforms::skin_joints_buffer`,
  holds each skin's inverse bindposes with the joint's slot in the bottom row's first
  component; a skin's entries are uploaded when the skin is added. A joint with no transform
  when its skin is added renders at the identity until it has one. Once a frame, before any
  camera renders, a compute pass (`SkinMatricesNode`, `skin_matrices.wgsl`) multiplies the two
  into `SkinUniforms::skin_matrices_buffer`, one finished matrix per skin and joint, which
  the mesh bind group binds as `joint_matrices`; the vertex shaders and bind group layouts
  are stock, and the previous frame's buffer serves motion vectors.
  `SkinUniforms::skinning_buffers` returns the pair a mesh bind group takes. An avatar's
  body and wearables name the same joint entities, so their joints cost the CPU one matrix
  each a frame however many meshes the avatar has. Stock bevy computes and uploads a
  finished matrix per skin and joint from the CPU each frame, and still does where skins use
  uniform buffers.
- **Throwaway**: `RenderMeshInstances` and `RenderMaterialInstances` mirrored into render-entity
  components with component-first lookups (`MeshInstanceLookup`, `MaterialInstanceLookup`,
  `validate_instance_mirror` feature); upstream #22966 removes the need.
- **Throwaway**: `ViewVisibility` carries previous-frame visibility instead of per-frame hash
  sets (`SetViewVisibility::set_visible`); upstream #22226.

## Shader and uniform hooks

- `UserGlobal(f32)` resource surfaces as `globals.user_global`; `ViewUserValue(Vec4)` on a
  camera surfaces as `view.user_value`, zero on a camera without it. The explorer puts the
  player's camera focus there (xyz, with w 1) for the camera-to-player fade.
- Light textures (upstream #18031): `PointLightTexture`, `SpotLightTexture`,
  `DirectionalLightTexture`, extended to multicolour cookies.
- Unclipped-depth emulation is forced on WebGPU, where the feature may be declared but not work.
- `MAX_MORPH_WEIGHTS` raised from 64 to 256.
- `specular_multiscatter` matches the Filament reference (upstream #23514); inverse tonemapping
  fix.
- `sectional_color_grading` fades the shadows section into the midtones over the level margin.
  Stock bevy gives that fade to the highlights, so the shadows section ends at a hard step, and a
  shadows gain darkens the pixels just above it: a dark rim along every shadow edge.
- `ColorGradingGlobal::untonemapped_mix` blends the color before the curve into the curve's
  output (0 is the curve alone, 1 no curve), so a camera can fade between a curve and
  `Tonemapping::None`. With `Tonemapping::None` the tonemapping pass still runs while the color
  grading is not the identity (`ColorGrading::is_identity`); stock bevy skips the pass, and with
  it exposure and grading. The explorer uses both for scenes' `PBPostProcessing`.
- A view keeps drawing with its last ready tonemapping pipeline, and that pipeline's curve's
  lookup table, while the variant for a new key (curve, dither, or a grading flag such as
  `HUE_ROTATE`) compiles. Stock bevy skips the pass until then, so the first hue shift or white
  balance showed a few frames with no curve and no grading.
- `rgb_to_hsv` gives a grey hue 0. Stock bevy divides by a chroma of 0, and the NaN reaches the
  image wherever a GPU's `min`/`max` keep it.
- The lit PBR shader can't give NaN from a two-component normal map (BC5, the texture variants'
  normal maps) whose texel has x² + y² over 1, nor from the Schlick fresnel when `VdotH` rounds
  past 1 (upstream #26473; the other sites it guards are not in 0.16). Depth of field and bloom
  spread such a pixel into a block.
- The vertex shader leaves a tangent with a zero direction unnormalized whatever its sign.
  Stock bevy skips only an all-zero tangent, but mikktspace writes `(0, 0, 0, 1)` for a vertex
  whose triangles give it no direction, and normalizing it made every triangle at that vertex
  NaN.

## glTF and images

- `GltfLoaderSettings::source` selects `GltfSourceMode::None` (default), `Document` or
  `Full`. Scenes and wearables keep the document for names and emissive strengths.
  The first load sets the policy for that path. Only `Full` keeps the GLB binary
  chunk and copies it when a buffer references it. Other modes move the chunk
  into the temporary buffers.
- A GLB read through `VecReader` (cache, variant or file realm) is held once while it loads.
  `VecReader::read_to_end` hands its bytes over to an empty target, without spare capacity, and
  the binary chunk stays in that allocation. A fresh download comes through `AsyncCursor`, which
  still copies the file out of its shared bytes. Stock bevy copies the file into the loader, then
  copies the chunk.
- `GltfLoader::uri_resolver` (`GltfPlugin::with_uri_resolver`): the host resolves every URI a
  glTF references. This is how content paths are contained; see the security page.
- `GltfLoader::image_path` (`GltfPlugin::with_image_path`): after the resolver, the host names
  the asset path of each image a glTF references by uri, from the settings the glTF loads it
  with (`GltfImageSettings`: colour space, sampler, asset usage). An asset path holds one asset
  with the settings of its first load, so the explorer gives each set of settings a path of its
  own (`ipfs::ipfs_path::gltf_image_path`): two glTFs that use one image file with different
  samplers draw each with its own. Loading the image and naming it for a material take the path
  from one function (`GltfUris::image`). Without the hook the resolved path is used.
- `KHR_texture_basisu`, `EXT_texture_webp` and `MSFT_texture_dds` are supported: `gltf`'s
  `allow_empty_texture` feature lets a file that requires basisu or dds (and textures with no
  `source`) through, and the loader tolerates a required webp, the one validation error `gltf`
  reports for it without its `EXT_texture_webp` feature (which would override the source order
  below). A texture with no `source` samples its extension image, KTX2 first when it has
  several; one with a PNG/JPEG fallback keeps the fallback. A KTX2, by path or embedded,
  decodes through `bevy_image`'s KTX2 route below; WebP and DDS through bevy's own decoders.
- KTX2 transcoder hook (`bevy_image::set_ktx2_transcoder`, `Ktx2Transcoder`): one process-wide
  host function, set once, that every KTX2 decode asks first. It gets the bytes and the asset
  path: the one `ImageLoader` loaded it from, or the labelled path the glTF loader decodes an
  embedded image at through `Image::from_buffer_at` (made public; `model.glb#Texture0`).
  `Image::from_buffer` passes `None` (bevy's LUTs). It returns `None` (bevy's own KTX2
  decode), bytes plus the format to decode them as instead (with the caller's `is_srgb`,
  sampler and asset usage), or an error. A global because `Image::from_buffer` has no plugin
  or loader to carry it. `image_processing` sets it to transcode UASTC to BC7, fails a KTX2
  it can't transcode whenever a path is given (glTF content never reaches bevy's own KTX2
  decode, which trusts the header), and uses the path to cache the result. Alongside it: KTX2 bytes are taken by their magic at any path,
  whatever type was declared (also under the `Guess` format setting, which the `image` crate
  can't guess for KTX2), so a KTX2 without a file extension or under another one loads too.
  DDS bytes decode as DDS whatever was declared, so a transcode the host cached over the KTX2
  bytes reads back from the same path.
- A DDS whose size, mip levels and data don't agree fails to load, with the reason: the check above
  runs on what the file declares. A block-compressed DDS with mip levels also fails when its
  sides aren't multiples of 4 and a level would hold more blocks once the base is rounded up to
  whole blocks, as wgpu needs. The BC KTX2 variant reader (`ipfs::bevy_variants`) refuses such sides
  too. Without mip levels, or with levels made from the rounded size, it loads rounded up, as
  upstream.
- In a DX10 DDS header the array size of a cubemap counts cubes, six layers each; upstream reads it
  as layers. A cubemap whose faces aren't square 2D images fails to load. An uncompressed DDS one
  texel wide or high is a 2D texture. Upstream makes it a 1D texture, which wgpu refuses when it has
  a height and which no material samples.
- `Image::try_into_dynamic` returns `IntoDynamicImageError::MissingData`, with the image, for one with
  too little data. Upstream panics.
- Every compressed decode (basis, dds, ktx2) gets the caller's asset usage, which upstream
  leaves at the default: a cached dds loads with `RENDER_WORLD` as its first load did.
- The patched crates' tests (`bevy_asset`, `bevy_image`, `bevy_gltf`, `bevy_animation`,
  `bevy_transform`, `bevy_text`, `bevy_ecs`, `bevy_pbr`) run in Explorer CI ("Test the patched Bevy
  crates"): they are git dependencies, so `cargo test --all` never runs them. Write the tree with `python3
  tooling/patched-sources.py materialise bevy`. Then, from `source`, seed its workspace with this
  lock file and run them there: `cp Cargo.lock ../bevy/Cargo.lock`, then `cargo test
  --manifest-path ../bevy/Cargo.toml -p bevy_asset -p bevy_image -p bevy_gltf -p bevy_animation
  -p bevy_transform -p bevy_text --lib --features
  bevy_asset/multi_threaded,bevy_gltf/dds,bevy_gltf/bevy_animation,bevy_image/ktx2,bevy_image/zstd,bevy_gltf/reduce_image_sizes`,
  and `cargo test
  --manifest-path ../bevy/Cargo.toml -p bevy_pbr --lib` for skinning and material grouping.
  For grouping alone, run `cargo test --manifest-path ../bevy/Cargo.toml -p bevy_pbr --lib
  visible_material_groups`. For the `bevy_ecs` table shrink tests, run
  `cargo test --manifest-path ../bevy/Cargo.toml -p bevy_ecs --lib -- storage::table::tests::shrink::`.
  Check that five tests passed. Cargo also exits successfully when the filter selects none.
- Accessors with no `bufferView` are accepted (zero-filled per spec; Blender morph targets). When a
  `KHR_draco_mesh_compression` primitive reads an accessor with neither a `bufferView` nor sparse
  data (its indices or an attribute), the load fails with an error naming the extension, so
  `image_processing` decodes the geometry and reloads it. A file that only lists the extension
  loads, zero-filled.
- Animation channels `gltf` would panic on are skipped, and the rest of the clip plays:
  `KHR_animation_pointer` channels, channels with no target node or an unknown target path, and
  samplers whose accessors don't fit the target (an input other than float scalars, an output of
  another type or component type, a `byteStride` shorter than the element, a `count` that reads
  past its bufferView, fewer values than keyframes, or, with no bufferView, more values than the
  keyframes use). `gltf` validates none of these, and upstream bevy panics on them. One warning per
  animation names the file, the number skipped and the first one's reason. Animating a
  pointed-to property (a material's emissive, say) is not supported.
- **Throwaway**: `KHR_mesh_quantization` (upstream #25954, backported without its coordinate
  conversion). A file that requires it loads: integer positions and texture coordinates are read
  as the floats they stand for, normals and tangents only from the signed normalized formats the
  extension allows (others warn, as upstream), integer morph targets are dequantized, and a
  primitive's bounds follow its position accessor's normalization. Tangents are read only through
  the attribute conversion, so a quantized tangent accessor is never read as floats. The meshes
  hold floats on the GPU; upstream #26030 keeps them quantized there.
- Morph target reads stop at the mesh's vertex count (patch 0118, on top of the backport above),
  so a target accessor's declared `count` never sizes an allocation: a zero-filled or sparse
  target holds at most one displacement per vertex. Upstream reads the full `count`; keep this
  patch on migration until upstream bounds it too.
- A primitive's morph-target image takes the glTF's `load_meshes` usage and transfer priority
  (patch 0048); upstream gives it the default usage. Scenes and wearables load meshes cpu-side
  only, so a mesh sent to the GPU goes through `common::util::upload_mesh`, which sends its
  target image too: a morph mesh whose target image is not in the render world is not drawn.
- Texture decode is skipped when `load_materials` is empty, with a 1x1 placeholder under the
  normal label: headless servers keep geometry without pixels.
- `Rgba16Unorm` textures are converted to 8-bit, preserving sampler and sRGB (the web can't
  sample 16-bit).
- `reduce_image_sizes` feature: standalone images enter the CPU resizer above 1024 pixels
  per dimension on wasm or 8192 on native. Embedded glTF images enter above 4 MiB of decoded
  data on either platform. Both loaders use `Image::resize_for_load`, which scales the target
  by the pixel stride. The glTF feature also enables the image loader feature.
- Before either resize decision, `Image::check_compressed_dimensions` rejects a compressed
  image with a side over `Image::MAX_LOAD_DIMENSION` (8192 pixels). Explorer checks the same
  limit in its BC KTX2 variant reader before unpacking. An oversized compressed image embedded
  in a glTF fails the entire model load even below 4 MiB. Explorer retries a failed converted
  GLB variant with the original model.
  Accepted blocks keep their dimensions and full GPU cost even on wasm. An 8192 × 8192 BC7
  level occupies 64 MiB before smaller mip levels.
- Smaller: glTF textures load sequentially rather than in parallel; non-embedded textures honour
  `render_asset_usages`; samplers survive downsizing; unique mesh names; default image format
  guessing.

## ECS, app and scene

- `World::shrink_table_to` and `World::shrink_archetype_to`
  ([upstream #26421](https://github.com/bevyengine/bevy/pull/26421), **throwaway**).
  The 0.16 port uses `ThinColumn`, the existing array layout helpers and `usize` capacities.
  On web, Explorer checks main-world tables and archetypes independently after a batch of
  scene despawns. Empty ones with capacity for at least 512 entities release their arrays
  completely, including the table's component and tick columns. Even a small allocation per
  column can prevent the allocator from merging adjacent free blocks. A vector can reach
  512 slots after just 257 rows. Loading another scene can grow those arrays again.
  Scene UI entities removed by `DespawnWith` are still live during the scan. Their storage
  can qualify on a later scene unload. Ordinary despawns and the render world keep their capacity.
- `HierarchyPropagatePlugin`, `Propagate<C>`, `PropagateStop<C>`, `PropagateOver<C>` (upstream
  #17575): propagate a component down the hierarchy.
- `children!` accepts more than twelve children (upstream #18865, #21099).
- The multi-threaded executor decides which systems conflict once, when a schedule is built,
  from their component access, and only tests bits while it runs (upstream #16885,
  **throwaway**). Stock 0.16 compares archetype-level access for every waiting system on every
  pass; in Genesis Plaza on the web that took about 5.4 ms a frame over the main schedules, and
  takes about 2.5 ms with this. Two systems that could conflict on some archetype no longer run
  together even when no entity has that archetype: add a `Without` filter to let them.
- Ignored command errors build no `BevyError` (upstream #19718: `HandleError::ignore_error`,
  `queue_silenced`): the `try_*` entity commands and the relationship hooks drop their error
  instead of handing it to `ignore`. Building a `BevyError` captures a backtrace whenever
  `RUST_BACKTRACE` is set, and despawning a hierarchy queues a failing `try_remove::<ChildOf>`
  per child plus every on-remove observer's `try_remove`, nested as deep as the hierarchy; a
  Genesis Plaza unload spent about a second capturing them.
- `SceneSpawner` forgets child instances when their parent is gone, and `unregister_instance`
  cancels a spawn that hasn't happened yet.
- `SceneSpawner::set_spawn_deadline`: queued `Scene` instances are written an entity at a time,
  parents before children, one instance after another in request order, until the deadline. The
  rest waits for the next run, and each run writes at least one entity. `None`, the default,
  spawns them whole with stock bevy's `write_to_world_with`; dynamic scenes and `spawn_sync`
  always do.
  - The progress is on the entities: each one not written yet carries a sparse-set marker, and a
    second, *ready* marker once its parent is written, the top-level ones first. Bevy shows a
    child whose parent has no visibility yet, so a child is never written before its parent.
  - A part-written instance's top-level entities are attached to the parent and kept
    `Visibility::Hidden` until it is complete; a `HiddenSceneRoot` component holds their own
    visibility, restored then unless something changed it meanwhile (none becomes `Inherited`).
    A descendant with an explicit `Visibility::Visible` still shows; glTF nodes are `Inherited`.
  - Its parent despawned, `despawn_instance` or `unregister_instance` despawn what was written,
    and drop the instance if it is still queued.
  - A scene replaced or removed mid-spawn starts the instance over. When none is ready although
    some are unwritten, those whose parent was despawned go too and the instance completes with
    what is left (its ready event fires); those the hierarchy does not reach are written in
    slices. An instance that fails to write, sliced or whole, is despawned and forgotten.
  - A part-written instance is finished in the world it started in: continuing it, despawning
    it or running `scene_spawner_system` on another world meanwhile panics before anything
    changes.
  - `spawn_progress` reports the queue and the instance being written, for diagnostics.
  - `spawn_as_child_hidden` keeps an instance hidden after it has spawned, until
    `reveal_instance_sync`.
  - The explorer sets the deadline each frame (`scene_runner::scene_spawn_slice`) and spawns glTF
    containers hidden until `update_ready_gltfs` has processed them, a node at a time within the
    same slice.
- Transform propagation (`mark_dirty_trees`, `propagate_parent_transforms`,
  `sync_simple_transforms`) is its own schedule, `PropagateTransforms`, which
  `TransformPropagate` runs with `propagate_transforms`. The explorer's early pass runs the same
  schedule, so each run walks only the trees changed since the previous one; two instances of
  the systems would each walk every tree the other had already walked. Tests in
  `bevy_transform`'s `plugins.rs` run both passes and check the globals and which trees each
  pass writes.
- `mark_dirty_trees` keys its early-out on this run's tick. With the single
  `PropagateTransforms` instance this behaves like upstream's `is_changed() && !is_added()`; it
  stays as a guard, because with a second instance of the systems upstream's check stops each
  instance at the other's marks, and a subtree changed between the passes is never propagated.
- `propagate_parent_transforms` (parallel) writes a dirty root's `GlobalTransform` with
  `set_if_neq`, as it already writes descendants. Upstream writes the root unconditionally, which
  marks it changed and makes every direct child recompute whenever anything in the tree moves; a
  scene root has hundreds of direct children. A just-added global still reads as changed, so its
  children still propagate. The `plugins.rs` tests fail a pass that marks a hierarchy global
  changed without changing its value. The one exception is an entity whose `ZeroScaled` flips,
  below.
- `GlobalTransform::from(Transform)` and `mul_transform` sanitise the affine: a zero scale
  component becomes `f32::EPSILON` and non-finite parts fall back to identity. A singular
  affine decomposes to a NaN rotation, which reached colliders as NaN AABBs and crashed parry's
  BVH build on zero-thickness glTF walls. Every derived `GlobalTransform` is safe by
  construction; the local `Transform` keeps its exact values, so scene read-back of what a scene
  wrote comes from locals (`TransformHelperPub::compute_relative_transform`), never from the
  global.
- `ZeroScaled`, a component that `Transform` requires, records that the entity or an ancestor has
  a scale of exactly zero on all three axes, which the sanitised global can no longer tell.
  Transform propagation writes it beside the global, and marks the global changed when it flips,
  since the children depend on both and a scale of zero and one of `f32::EPSILON` give equal
  globals. A `ZeroScaled` entity has a global scale of `f32::EPSILON`
  (`GlobalTransform::mul_transform_with_zero_scale`): the first zero keeps its rotation and
  translation, with each axis set to that length, and below it an entity's own scale is left
  out. `TransformHelper` and `TransformHelperPub` follow the same rule through
  `GlobalTransform::try_from_chain`; code that composes a global to use beside propagated ones
  does the same. `TransformHelperPub::compute_relative_transform` does not: it reports to scenes
  the scales they wrote. Otherwise a large scale below a zero or above one multiplies
  `f32::EPSILON` back up, and colliders, text and meshes below it take that size; and a tiny
  scale below a zero could underflow the global to NaN. The translation below a zero still
  applies: the `AvatarAttach` sync places an entity below a zero-scaled parent by a local offset
  divided by `f32::EPSILON`.
  The render world's lists of what each view draws (`extract_cameras` for cameras,
  `create_render_visible_mesh_entities` for lights) leave out a mesh that `ZeroScaleCull`
  (`bevy_render::mesh`) says is culled: a `ZeroScaled` `Mesh3d` that is neither skinned, since
  joints place a skinned mesh, nor marked `RenderZeroScaleMesh`. Scenes hide pools of thousands
  of entities with a zero scale, so such meshes must stay out of the lists. Leaving them out
  there drops them from every pass and from the cached bins in the same frame, and keeps
  `ViewVisibility` and mesh extraction as they are; frustum culling can't do it, since a tiny
  box inside the frustum is visible. Lights below a zero scale still shine. Scene imposter bakes
  build their own list, without this check, so they still draw such meshes; a filter there must
  also apply to the count of materials a bake waits for. A mesh that must still draw below a
  zero scale, as the particle renderer's does, needs `RenderZeroScaleMesh`. Nametags go without
  it: an avatar scaled to nothing shows no tag.
- `bevy_animation`: newly added graphs are threaded the same frame (no one-frame T-pose);
  evaluator hash maps replaced with dense index lists; the evaluator stack is cleared.
  `AnimationTransitions` fades a new clip in linearly over the current pose, also over a
  transition that is still running, so the pose does not jump. A paused main clip leaves the
  blend at once: its weight drops to 0 and it stays in the player at its position, so the
  weights still sum to 1. The tests in `transition.rs` cover each case.
- `bevy_text`: faces of removed `Font` assets are evicted from the cosmic font system;
  `TextFont` is `PartialEq`.
- `bevy_winit`: modifier transitions reported only via `ModifiersChanged` are synthesised as key
  events, so a modifier swallowed by an OS chord doesn't stick; `UpdateMode::Reactive` timing
  fix.
- `WorldId::new` takes `try_update` behind `target_has_atomic = "ptr"` with the `fetch_update`
  fallback (upstream #26020, **throwaway**); `try_update` needs Rust 1.95, so `bevy`, `bevy_ecs`
  and `bevy_input_focus` declare `rust-version = "1.95.0"`. The native builds pin 1.99.1 and the
  web build pins `nightly-2026-04-15` (`apps/bevy-explorer/build-web.py`, `source/justfile`); both
  are above that floor.

## UI

- Each font face, physical size and smoothing combination starts with a 256 × 256
  glyph atlas instead of 512 × 512. A sparse page saves 768 KiB of CPU image
  data and the same amount of nominal texture storage. Additional pages start at
  512 × 512. Each page is sized once at creation to fit at least its first glyph
  plus padding.
- `BorderColor { left, top, right, bottom }` with `BorderColor::all` (upstream #18682).
- `CameraCursorPosition` on a camera gives UI picking a per-camera cursor, for render-to-texture
  UI; cursor positions are in physical coordinates.
- `Interaction::Pressed` is dropped when the pointer leaves the node.
- Layout runs on taffy 0.7.7 plus the series in `rendering/bevy-explorer/patches/taffy`, a
  backport of upstream DioxusLabs/taffy#1152: a flex container sized by its content counts a
  non-shrinking child's negative main-axis margin as a negative length, so its width is the sum
  of its children's outer widths. Drop the series when bevy moves to taffy >= 0.14.

## Visibility and small changes

- **Throwaway** (upstream [#21599](https://github.com/bevyengine/bevy/pull/21599), `8e05017d59`).
  Drop this backport when upgrading to Bevy 0.17.3 or later.
  Removing `NotShadowCaster` invalidates specialization only for entities that still hold
  `MeshMaterial3d<M>`. Otherwise a despawn can reinsert a specialization tick after
  cleanup, leaving it in the map indefinitely.
- `ComputedCameraValues` fields, `RenderMaterialInstance` fields public; `Projection` is
  `PartialEq`.
- Web screenshots blit through the sRGB swapchain view (upstream #22090).
- **Throwaway**: a skinned mesh marked `DynamicSkinnedMeshBounds` is culled by its joints
  (upstream #21837). `Mesh::generate_skinned_mesh_bounds` stores one box per joint, and
  `update_skinned_mesh_bounds` (`bevy_render::view::visibility`, after `calculate_bounds`)
  rebuilds the entity's `Aabb` from the joints' transforms each frame. The glTF loader adds
  neither: the explorer marks the meshes it wants (an avatar's body, wearables and ghost, an
  emote's prop). Morph targets are not covered, and a mesh with a joint that no longer exists
  keeps the box it had. A marked mesh's `Aabb` changes every frame, so a system that reacts
  to `Changed<Aabb>` runs for it every frame: leave marked meshes out of one that does work
  (`update_bias` in `scene_runner` does). Generate the boxes while the mesh still has its
  vertices: `Mesh::attribute` panics on a mesh kept for the render world alone.
- **Throwaway**: a `VisibilityRange` keeps its index in the GPU table of ranges for the life of
  the app (upstream #24381). A mesh's instance data holds that index and is written again only
  when the mesh changes, so stock 0.16, which numbers the ranges again whenever one is added or
  removed, leaves the other meshes fading over another mesh's distances. The landscape's trees
  and impostors carry a range per size, and come and go as the camera walks.
- A web window with `fit_canvas_to_parent` takes its canvas's size when it is created
  (`bevy_winit` `create_windows`): winit's first resize arrives before the window is registered
  and is dropped, and an app-side resize would be written back as a fixed CSS size, so the canvas
  would stop following the page.
- `check_dir_light_mesh_visibility` marks the shadow casters it deferred by entity. Stock bevy
  makes a new `ViewVisibility` query in that command every frame, which matches the archetypes
  that hold `ViewVisibility` again each time.
- **Throwaway**: remove point lights and spotlights that leave the extracted set
  ([#22857](https://github.com/bevyengine/bevy/pull/22857),
  [#26480](https://github.com/bevyengine/bevy/pull/26480)). In 0.16 a light can leave
  `GlobalVisibleClusterableObjects` while its `ViewVisibility` stays true. `extract_lights`
  compares the previous render entities with the two batches it builds. Removing
  `ExtractedPointLight` releases the shadow views through `extracted_light_removed` and
  stops `prepare_lights` reserving shadow layers for that light.
  Drop this patch on a Bevy release that includes #26480. On 0.19 or 0.20, cherry-pick
  #26480 to release the shadow views when the extracted light is removed.
- Fixes with no API surface: unicode asset paths, skin buffer growth, missing cascades panic,
  bad vertices for a frame on second mesh load, sparse index warning, `embedded_asset!` paths
  from a Windows build host (`file!()` backslashes on a non-Windows target such as wasm).

## Parry

- A `TriMesh` computes pseudo-normals only for `ORIENTED` and `FIX_INTERNAL_EDGES` (patch 0004).
  `FIX_INTERNAL_EDGES` contains the `MERGE_DUPLICATE_VERTICES` bit, so stock parry also computes
  them for a mesh that only merges vertices, as glTF colliders do. On such a mesh
  `contains_local_point` and `project_local_point_and_get_feature` take their path without
  pseudo-normals; the engine calls neither.
- `TriMesh::scaled` scales its own BVH; stock parry scales a clone (patch 0005).
- Drop each of the two when the pinned parry release has the same change.
- Parry's `parry3d-f64` tests run in the explorer's CI on Linux ("Test the patched parry
  crate"). Run them from `source` after `python3 tooling/patched-sources.py materialise parry`:
  `cp Cargo.lock ../forks/parry/Cargo.lock`, then `cargo test --manifest-path
  ../forks/parry/Cargo.toml -p parry3d-f64 --lib`.

## Changing bevy

The same steps change any source under `rendering/bevy-explorer/patches`; use its name in place
of `bevy`. The commands are `python3 tooling/patched-sources.py <command>`, with the path from the
repository root.

- **Files.** `patches/<name>/source.toml` records the upstream repository and commit, the licence
  of the source (`license`), the git tree ids before and after the series, `rev` and `nix_hash`.
  `patches/<name>/series` holds the patches in order.
- **`rev`** is a commit with no parent and a fixed author, time and message. Its tree is the
  patched source, so its id follows from the upstream commit and the series alone. This
  repository holds it at `refs/patched-sources/<name>/<rev>`, and both Cargo files name each
  source as `git` + `rev`: a fresh checkout builds with `cargo build --locked` and no other step.
- **`edit bevy`** writes the tree at `rendering/bevy-explorer/bevy`
  (`rendering/bevy-explorer/forks/<name>` for every other source; git ignores both) and makes
  both Cargo files read that path. Edit the tree in place and build as usual. When the series
  changed below the edits, `edit` applies them again; on a conflict it names the files and
  changes nothing. `edit bevy --stop` names the `rev` again.
- **`export bevy -m "subject"`** writes the edits as the next patch file, records the new tree id
  and `rev`, and names that `rev` in both Cargo files. Commit the patch, `source.toml` and the
  Cargo files, and update this page in the same PR.
- **`repin bevy`** rebuilds the source from its upstream commit and series, records the tree ids
  and `rev`, and names that `rev` in both Cargo files. Use it after a change of `commit`, after a
  change of the series by hand, and after an `export` that stopped before its last write.
- **Avatar preview.** After export or repin, copy the new revision into
  `rendering/avatar-preview/Cargo.toml` and `Cargo.lock` if they use the changed source.
  This separate workspace repeats only the patches it uses. The integration guard checks
  those pins against the Explorer's.
- **No workflow files.** A tree must hold nothing under `.github/workflows/`: GitHub refuses
  the push of such a commit from the CI job's token. A source whose upstream has a `.github`
  directory lists it in `exclude`; the tool fails a tree that still holds a workflow file.
- **Upgrade.** Set `commit` and `ref` in `source.toml` to the new upstream commit and run
  `repin bevy`. It stops at the first patch that does not apply: correct that patch and run it
  again until it passes. Then record `nix_hash` as the Nix entry below says.
- **`publish --remote https://github.com/<you>/dcl-one`** pushes each new `rev` to your fork.
  GitHub serves a fork's commits through this repository by id, so Cargo fetches the `rev` from
  this repository's URL before the merge, in CI and locally. After the merge the
  `bevy-explorer-publish-sources` workflow runs `publish` on `main`: it rebuilds each `rev` that
  this repository lacks and pushes its ref ([ADR](../../../../docs/adr/2026-11-17-explorer-patched-sources-published-by-ci.md)).
  A manual run of that workflow repairs a failed run. Never delete a ref: older revisions build
  from it.
- **Checks.** `pins` works offline, in the CI job that every build job needs. It fails when a
  `rev` in a Cargo file is not the one in `source.toml`, when a Cargo file names a git source
  that is not this repository or one in `OTHER_GIT` of the tool, and while a source is in edit
  mode. A new git dependency needs an entry there, with its commit.
  `publish --check --fetchable` runs in the same job and proves that this repository serves each
  `rev`, with a ref or from a fork; the daily drift workflow runs `publish --check`, which needs
  the ref. `verify` rebuilds
  a source from upstream and proves the tree ids and `rev`: CI runs it on each source that a PR
  or a push to `main` changes, and the daily drift workflow runs it on all of them. `materialise`
  fails when the tree it wrote is not `rev`.
- **`status`** says which trees are missing, current, stale or edited. `materialise --force bevy`
  drops the edits.
- **Nix.** `infra/packages/bevy-explorer.nix` fetches `commit` with `nix_hash` and runs the same
  tool. CI does not build the Nix package, so nothing there proves `nix_hash`: after a change of
  `commit`, run `nix build .#bevy-explorer.sources`, which fails with the hash to record.
- `.gitattributes` sets `-text -whitespace` on `patches/**`, so patch bytes stay exact on every
  platform. Never reformat a patch file.
- The `git` + `rev` entries are in the patch tables of `source/Cargo.toml`, except `boimp`: it is
  not on crates.io, so `[workspace.dependencies]` names it by `git` + `rev`. `[patch.crates-io]`
  lists the crates that the workspace or an ecosystem crate names by crates.io version (five of
  bevy); the other crates of a source follow from the same checkout. Three
  `[patch."https://github.com/robtfm/..."]` tables catch the manifests that name a former fork by
  git. With `Cargo.lock` nothing fetches those repositories.
- The patched sources are not workspace members, so the explorer's Clippy and Rustfmt gates
  never reach them. Cargo caps the rustc warnings of a git dependency; a source in edit mode
  shows its own. Bevy's root `Cargo.toml` allows `dead_code` (code our feature set leaves unused)
  and `mismatched_lifetime_syntaxes` (a lint newer than bevy 0.16). Don't run Clippy inside
  bevy's own workspace: its code predates this toolchain's lints.
- Backport an upstream change: `edit bevy`, `git fetch https://github.com/bevyengine/bevy <sha>`,
  then `git format-patch -1 --stdout <sha> | git apply --directory=rendering/bevy-explorer/bevy`,
  then `export`. Name the upstream PR on this page, as the entries above do.
- Our delta over upstream, for a migration: `python3 tooling/patched-sources.py divergence bevy` lists
  files and lines changed by crate, and the series is the delta itself.
- CI reuses cached engine builds until their inputs change: Cargo would otherwise rebuild a path
  dependency after every checkout, since a checkout makes every file new.
  `tooling/bevy-mtimes.py` records the engine, in-tree crate and protocol files' blob ids and
  times with the cache and gives unchanged files, and directories that hold the same names, their
  times back; every job that caches the explorer's target runs it. A job that builds several
  targets restores them in one call, or an older manifest can give a changed input a time older
  than the other target's build.
- The lockfile is edited by hand, never with `cargo update`: see the dependencies section of
  [contributing](contributing.md).
