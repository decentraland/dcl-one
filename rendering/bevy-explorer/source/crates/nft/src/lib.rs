#![forbid(unsafe_code)]

pub mod asset_source;
mod diagnostics;
mod extended_image_loader;
mod media;

use std::{
    f32::consts::{FRAC_PI_2, PI},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use asset_source::{Nft, NftLoader};
use av::{EngineVideo, VideoPlayer};
use bevy::{
    asset::{LoadState, RenderAssetTransferPriority, RenderAssetUsages},
    gltf::{Gltf, GltfMaterialName},
    math::FloatOrd,
    platform::collections::{hash_map::Entry, HashMap, HashSet},
    prelude::*,
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
    scene::InstanceId,
    tasks::{AsyncComputeTaskPool, IoTaskPool, Task},
};
use common::{
    sets::SceneSets,
    structs::{AppConfig, PrimaryUser},
    util::{reqwest_client, TaskCompat, TaskExt, TryPushChildrenEx},
};
use dcl_component::{
    proto_components::{
        sdk::components::{NftFrameType, PbNftShape, PbVideoPlayer},
        Color3DclToBevy,
    },
    SceneComponentId,
};
use dcl_types::interface::ComponentPosition;
use extended_image_loader::ExtendedImageLoader;
use ipfs::ipfs_path::IpfsPath;
use media::{
    AnimatedFrames, AnimationBudget, AnimationReservation, ContentKind, NotAnimated, ProbeError,
};
use once_cell::sync::Lazy;
use reqwest::Url;
use scene_material::{SceneBound, SceneMaterial};
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::{material::VideoTextureOutput, AddCrdtInterfaceExt},
    ContainerEntity, SceneEntity,
};

const NFT_SHAPE_DEFAULT_COLOR: Color = Color::srgb(0.6404918, 0.611472, 0.8584906);

pub struct NftShapePlugin;

impl Plugin for NftShapePlugin {
    fn build(&self, app: &mut App) {
        app.register_asset_loader(NftLoader);
        app.preregister_asset_loader::<ExtendedImageLoader>(extended_image_loader::EXTENSIONS);
        app.init_asset::<Nft>();
        app.init_resource::<AnimationBudget>();
        app.init_resource::<AnimationSources>();
        app.init_resource::<NftHttpClient>();
        app.add_plugins(diagnostics::NftDiagnosticsPlugin);
        app.add_crdt_lww_component::<PbNftShape, NftShape>(
            SceneComponentId::NFT_SHAPE,
            ComponentPosition::EntityOnly,
        );
        app.add_systems(
            Update,
            (
                update_nft_shapes,
                load_frame,
                process_frame,
                load_nft,
                apply_nft_probe,
                load_animations,
                show_animations,
                drop_unshown_animations,
                bind_nft_video,
                animate_nft_images,
                resize_nft,
            )
                .in_set(SceneSets::PostLoop),
        );
    }

    fn finish(&self, app: &mut App) {
        app.init_asset_loader::<ExtendedImageLoader>();
    }
}

#[derive(Component)]
pub struct NftShape(pub PbNftShape);

impl From<PbNftShape> for NftShape {
    fn from(value: PbNftShape) -> Self {
        Self(value)
    }
}

#[derive(Component)]
pub struct NftShapeMarker;

#[derive(Component)]
pub struct RetryNftShape;

fn update_nft_shapes(
    mut commands: Commands,
    query: Query<(Entity, &NftShape, &SceneEntity), Changed<NftShape>>,
    existing: Query<(Entity, &ChildOf), With<NftShapeMarker>>,
    mut removed: RemovedComponents<NftShape>,
    asset_server: Res<AssetServer>,
) {
    // remove changed and deleted nodes
    let old_parents = query
        .iter()
        .map(|(e, ..)| e)
        .chain(removed.read())
        .collect::<HashSet<_>>();
    for (ent, par) in existing.iter() {
        if old_parents.contains(&par.parent()) {
            commands.entity(ent).despawn();
        }
    }

    // add new nodes
    for (ent, nft_shape, scene_ent) in query.iter() {
        // spawn parent
        let nft_ent = commands
            .spawn((
                Transform::from_scale(Vec3::new(0.5, 0.5, 1.0)),
                Visibility::default(),
                NftShapeMarker,
            ))
            .try_with_children(|c| {
                // spawn frame
                c.spawn((
                    Transform::default(),
                    Visibility::default(),
                    FrameLoading {
                        frame_type: nft_shape.0.style(),
                        color: nft_shape
                            .0
                            .color
                            .map(|color| color.convert_srgb())
                            .unwrap_or(NFT_SHAPE_DEFAULT_COLOR),
                    },
                    scene_ent.clone(),
                ));

                // spawn content
                c.spawn((
                    Transform::default(),
                    Visibility::default(),
                    NftLoading(asset_server.load(format!(
                        "nft://{}.nft",
                        urlencoding::encode(&nft_shape.0.urn)
                    ))),
                    scene_ent.clone(),
                ));
            })
            .id();

        commands.entity(ent).try_push_children(&[nft_ent]);
    }
}

#[derive(Component)]
pub struct FrameLoading {
    frame_type: NftFrameType,
    color: Color,
}

#[derive(Component)]
pub struct FrameProcess {
    instance: InstanceId,
    color: Color,
}

fn load_frame(
    mut commands: Commands,
    q: Query<(Entity, &FrameLoading)>,
    asset_server: Res<AssetServer>,
    mut gltf_handles: Local<HashMap<NftFrameType, Handle<Gltf>>>,
    gltfs: Res<Assets<Gltf>>,
    mut scene_spawner: ResMut<SceneSpawner>,
) {
    for (ent, frame) in q.iter() {
        // get frame
        let h_gltf = match gltf_handles.entry(frame.frame_type) {
            Entry::Vacant(vacancy) => {
                if let Some(path) = NFTSHAPE_LOOKUP.get(&frame.frame_type).unwrap() {
                    vacancy.insert(asset_server.load(*path)).clone()
                } else {
                    commands.entity(ent).remove::<FrameLoading>();
                    continue;
                }
            }
            Entry::Occupied(occupancy) => occupancy.get().clone(),
        };
        let Some(gltf) = gltfs.get(h_gltf.id()) else {
            debug!("waiting for frame");
            continue;
        };

        // \o/
        let transform = if frame.frame_type == NftFrameType::NftClassic {
            Transform::from_rotation(Quat::from_rotation_x(PI))
        } else {
            Transform::from_rotation(Quat::from_rotation_x(-FRAC_PI_2))
        };

        let child = commands.spawn((transform, Visibility::default())).id();

        let instance = scene_spawner.spawn_as_child(gltf.default_scene.clone().unwrap(), child);
        commands
            .entity(ent)
            .remove::<FrameLoading>()
            .try_insert(FrameProcess {
                instance,
                color: frame.color,
            })
            .try_push_children(&[child]);
    }
}

fn process_frame(
    mut commands: Commands,
    q: Query<(Entity, &FrameProcess, &SceneEntity)>,
    scene_spawner: Res<SceneSpawner>,
    mat_nodes: Query<(&MeshMaterial3d<StandardMaterial>, Option<&GltfMaterialName>)>,
    mats: ResMut<Assets<StandardMaterial>>,
    mut new_mats: ResMut<Assets<SceneMaterial>>,
    scenes: Query<&RendererSceneContext>,
    config: Res<AppConfig>,
) {
    for (ent, frame, scene_ent) in q.iter() {
        if scene_spawner.instance_is_ready(frame.instance) {
            commands.entity(ent).remove::<FrameProcess>();
            let Ok(bounds) = scenes
                .get(scene_ent.root)
                .map(|ctx| ctx.scene_bounds.clone())
            else {
                continue;
            };
            for spawned_ent in scene_spawner.iter_instance_entities(frame.instance) {
                if let Some((mat, maybe_name)) = mat_nodes
                    .get(spawned_ent)
                    .ok()
                    .and_then(|(h_mat, name)| mats.get(h_mat).map(|mat| (mat, name)))
                {
                    let maybe_name = maybe_name.map(|name| name.0.to_lowercase());
                    let mut mat_clone = mat.clone();
                    if maybe_name
                        .iter()
                        .any(|name| name.contains("pictureframe") || name.contains("mat_ck"))
                    {
                        mat_clone.base_color = frame.color;
                    }
                    if maybe_name.iter().any(|name| {
                        name.contains("pictureframe")
                            || name.contains("mat_ck")
                            || name.contains("ground")
                    }) {
                        mat_clone.double_sided = true;
                        mat_clone.cull_mode = None;
                    }
                    commands
                        .entity(spawned_ent)
                        .remove::<MeshMaterial3d<StandardMaterial>>()
                        .try_insert(MeshMaterial3d(new_mats.add(SceneMaterial {
                            base: mat_clone,
                            extension: SceneBound::new(&bounds, config.graphics.oob),
                        })));
                }
            }
        }
    }
}

#[derive(Component)]
pub struct NftLoading(Handle<Nft>);

/// The check of what an NFT's `image_url` holds, while its still image shows.
#[derive(Component)]
pub(crate) struct NftProbe {
    task: Task<Result<ContentKind, ProbeError>>,
    image_url: Url,
}

/// An NFT drawn as a still image from its `image_url`.
#[derive(Component)]
pub(crate) struct NftStill;

/// An NFT whose `image_url` is a video, played by an engine video player on this entity.
#[derive(Component)]
pub(crate) struct NftVideo;

/// An NFT showing the animation of its `image_url`, decoded once for every NFT with that URL.
#[derive(Component)]
#[relationship(relationship_target = AnimationViewers)]
pub(crate) struct ShowsAnimation(Entity);

/// The NFTs showing an animation; it is dropped when the last one goes.
#[derive(Component)]
#[relationship_target(relationship = ShowsAnimation)]
pub(crate) struct AnimationViewers(Vec<Entity>);

/// The URL an animation entity loads, one per URL ([`AnimationSources`]).
#[derive(Component)]
pub(crate) struct AnimationSource(Url);

/// The animation entity of each URL being loaded or shown.
#[derive(Resource, Default)]
pub(crate) struct AnimationSources(HashMap<Url, Entity>);

/// An animation waiting for one of the [`MAX_ANIMATION_LOADS`] download and decode slots.
#[derive(Component)]
pub(crate) struct AnimationQueued;

/// An animation's download, on the IO pool.
#[derive(Component)]
pub(crate) struct AnimationFetching(Task<Result<Vec<u8>, ProbeError>>);

/// An animation's decode, on the async compute pool. Dropping it, with its entity, stops the
/// decode before its next frame.
#[derive(Component)]
pub(crate) struct AnimationDecoding {
    task: Task<Result<AnimatedFrames, NotAnimated>>,
    cancelled: Arc<AtomicBool>,
}

impl Drop for AnimationDecoding {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}

/// The HTTP client every probe and animation download shares, so they reuse its connections.
#[derive(Resource, Clone)]
pub(crate) struct NftHttpClient(reqwest::Client);

impl Default for NftHttpClient {
    fn default() -> Self {
        Self(reqwest_client())
    }
}

/// An animation that turned out not to animate; its NFTs keep their still image.
#[derive(Component)]
pub(crate) struct AnimationFailed;

/// An animation drawn as its first frame, because the animations together would pass
/// [`media::ANIMATION_TOTAL_BUDGET`].
#[derive(Component)]
pub(crate) struct NftAnimationShownStill(Handle<Image>);

/// An animation's frames, the image they are drawn into, and the bytes they hold.
#[derive(Component)]
pub(crate) struct NftAnimation {
    frames: AnimatedFrames,
    image: Handle<Image>,
    index: usize,
    shown_for: Duration,
    _reservation: AnimationReservation,
}

/// Downloads and decodes running at once, which bounds the memory they hold before the frames
/// are counted against the animation budget.
pub(crate) const MAX_ANIMATION_LOADS: usize = 2;

/// Draws the NFT's `image_url` as a still image at once, then asks what it holds.
#[allow(clippy::too_many_arguments)]
fn load_nft(
    mut commands: Commands,
    q: Query<(Entity, &SceneEntity, &NftLoading)>,
    asset_server: Res<AssetServer>,
    nfts: Res<Assets<Nft>>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
    mut mesh: Local<Option<Handle<Mesh>>>,
    scenes: Query<&RendererSceneContext>,
    config: Res<AppConfig>,
    http: Res<NftHttpClient>,
) {
    for (ent, scene_ent, nft) in q.iter() {
        let Some(nft) = nfts.get(nft.0.id()) else {
            if let LoadState::Failed(_) = asset_server.load_state(nft.0.id()) {
                debug!("nft failed");
                commands.entity(ent).remove::<NftLoading>();
            } else {
                debug!("waiting for nft");
            }
            continue;
        };

        let Ok(bounds) = scenes
            .get(scene_ent.root)
            .map(|ctx| ctx.scene_bounds.clone())
        else {
            continue;
        };
        commands.entity(ent).remove::<NftLoading>();

        let ipfs_path = IpfsPath::new_from_url(&nft.image_url, "image");
        let h_image: Handle<Image> = asset_server.load(PathBuf::from(&ipfs_path));
        commands.entity(ent).try_insert((
            NftStill,
            NftResize(h_image.clone()),
            Transform::from_translation(Vec3::Z * 0.03),
            Mesh3d(
                mesh.get_or_insert_with(|| meshes.add(Rectangle::default()))
                    .clone(),
            ),
            MeshMaterial3d(materials.add(SceneMaterial {
                base: StandardMaterial {
                    base_color_texture: Some(h_image),
                    alpha_mode: AlphaMode::Blend,
                    ..Default::default()
                },
                extension: SceneBound::new(&bounds, config.graphics.oob),
            })),
        ));

        // only an http(s) url can turn out to animate or play
        let Some(image_url) = Url::parse(&nft.image_url)
            .ok()
            .filter(|url| matches!(url.scheme(), "http" | "https"))
        else {
            continue;
        };
        let task = IoTaskPool::get().spawn_compat(media::probe(http.0.clone(), image_url.clone()));
        commands
            .entity(ent)
            .try_insert(NftProbe { task, image_url });
    }
}

/// Swaps an NFT's still image for a video or a shared animation once its probe says so.
fn apply_nft_probe(
    mut commands: Commands,
    mut q: Query<(
        Entity,
        &SceneEntity,
        &mut NftProbe,
        &MeshMaterial3d<SceneMaterial>,
    )>,
    mut materials: ResMut<Assets<SceneMaterial>>,
    mut sources: ResMut<AnimationSources>,
    // a source no NFT shows any more is being dropped, so it is replaced rather than joined
    existing: Query<(), (With<AnimationSource>, With<AnimationViewers>)>,
) {
    // sources spawned in this run don't exist in the world until its commands apply
    let mut spawned = HashSet::new();
    for (ent, scene_ent, mut probe, material) in q.iter_mut() {
        let Some(kind) = probe.task.complete() else {
            continue;
        };
        commands.entity(ent).remove::<NftProbe>();
        match kind {
            Err(e) => debug!("nft media {}: {e}; kept as a still image", probe.image_url),
            Ok(ContentKind::Still) => (),
            Ok(ContentKind::Video) => {
                // black until the video tells its size
                if let Some(material) = materials.get_mut(material.id()) {
                    material.base.base_color = Color::BLACK;
                    material.base.base_color_texture = None;
                }
                // an NFT plays looped at full volume; the player keeps it silent outside its scene
                commands
                    .entity(ent)
                    .remove::<(NftStill, NftResize)>()
                    .try_insert((
                        VideoPlayer::from(PbVideoPlayer {
                            src: probe.image_url.to_string(),
                            playing: Some(true),
                            r#loop: Some(true),
                            volume: Some(1.0),
                            ..Default::default()
                        }),
                        ContainerEntity {
                            container: ent,
                            root: scene_ent.root,
                            container_id: scene_ent.id,
                        },
                        EngineVideo,
                        NftVideo,
                    ));
            }
            Ok(ContentKind::Animatable) => {
                let source = match sources.0.get(&probe.image_url) {
                    Some(source) if existing.contains(*source) || spawned.contains(source) => {
                        *source
                    }
                    _ => {
                        let source = commands
                            .spawn((AnimationSource(probe.image_url.clone()), AnimationQueued))
                            .id();
                        spawned.insert(source);
                        sources.0.insert(probe.image_url.clone(), source);
                        source
                    }
                };
                commands.entity(ent).try_insert(ShowsAnimation(source));
            }
        }
    }
}

/// Downloads and decodes the queued animations, [`MAX_ANIMATION_LOADS`] at a time.
#[allow(clippy::type_complexity)]
fn load_animations(
    mut commands: Commands,
    queued: Query<(Entity, &AnimationSource), With<AnimationQueued>>,
    mut fetching: Query<(Entity, &AnimationSource, &mut AnimationFetching)>,
    mut decoding: Query<(Entity, &AnimationSource, &mut AnimationDecoding)>,
    mut images: ResMut<Assets<Image>>,
    budget: Res<AnimationBudget>,
    http: Res<NftHttpClient>,
) {
    for (ent, source, mut fetch) in fetching.iter_mut() {
        let Some(result) = fetch.0.complete() else {
            continue;
        };
        let mut entity = commands.entity(ent);
        entity.remove::<AnimationFetching>();
        match result {
            Ok(bytes) => {
                let cancelled = Arc::new(AtomicBool::new(false));
                let flag = cancelled.clone();
                let task = AsyncComputeTaskPool::get().spawn(async move {
                    media::decode_animation(&bytes, media::ANIMATION_FRAME_BUDGET, &flag)
                });
                entity.try_insert(AnimationDecoding { task, cancelled });
            }
            Err(e) => {
                debug!("nft animation {}: {e}; kept as a still image", source.0);
                entity.try_insert(AnimationFailed);
            }
        }
    }

    for (ent, source, mut decode) in decoding.iter_mut() {
        let Some(result) = decode.task.complete() else {
            continue;
        };
        let mut entity = commands.entity(ent);
        entity.remove::<AnimationDecoding>();
        match result {
            Ok(frames) => {
                let image = images.add(frame_image(&frames, 0));
                match budget.reserve(frames.bytes()) {
                    Some(reservation) => entity.try_insert(NftAnimation {
                        frames,
                        image,
                        index: 0,
                        shown_for: Duration::ZERO,
                        _reservation: reservation,
                    }),
                    None => entity.try_insert(NftAnimationShownStill(image)),
                };
            }
            Err(not_animated) => {
                debug!(
                    "nft animation {}: {not_animated}; kept as a still image",
                    source.0
                );
                entity.try_insert(AnimationFailed);
            }
        }
    }

    let running = fetching.iter().len() + decoding.iter().len();
    for (ent, source) in queued
        .iter()
        .take(MAX_ANIMATION_LOADS.saturating_sub(running))
    {
        let task =
            IoTaskPool::get().spawn_compat(media::fetch_source(http.0.clone(), source.0.clone()));
        commands
            .entity(ent)
            .remove::<AnimationQueued>()
            .try_insert(AnimationFetching(task));
    }
}

/// Draws each NFT showing an animation from the animation's image once it has one, and puts back
/// the still image of an NFT whose animation failed.
#[allow(clippy::type_complexity)]
fn show_animations(
    mut commands: Commands,
    viewers: Query<(Entity, &ShowsAnimation, &MeshMaterial3d<SceneMaterial>), With<NftStill>>,
    sources: Query<(
        Option<&NftAnimation>,
        Option<&NftAnimationShownStill>,
        Has<AnimationFailed>,
    )>,
    mut materials: ResMut<Assets<SceneMaterial>>,
) {
    for (ent, shows, material) in viewers.iter() {
        let Ok((animation, shown_still, failed)) = sources.get(shows.0) else {
            continue;
        };
        if failed {
            commands.entity(ent).remove::<ShowsAnimation>();
            continue;
        }
        let Some(image) = animation
            .map(|animation| &animation.image)
            .or(shown_still.map(|still| &still.0))
        else {
            continue;
        };
        if let Some(material) = materials.get_mut(material.id()) {
            material.base.base_color_texture = Some(image.clone());
        }
        commands
            .entity(ent)
            .remove::<NftStill>()
            .try_insert(NftResize(image.clone()));
    }
}

/// Drops the animations no NFT shows any more, with their frames and budget.
fn drop_unshown_animations(
    mut commands: Commands,
    q: Query<(Entity, &AnimationSource, Option<&AnimationViewers>)>,
    mut sources: ResMut<AnimationSources>,
) {
    for (ent, source, viewers) in q.iter() {
        if viewers.is_none_or(|viewers| viewers.0.is_empty()) {
            if sources.0.get(&source.0) == Some(&ent) {
                sources.0.remove(&source.0);
            }
            commands.entity(ent).despawn();
        }
    }
}

/// An image holding one frame of an animation, which later frames are copied into.
fn frame_image(frames: &AnimatedFrames, index: usize) -> Image {
    let (width, height) = frames.size();
    Image::new(
        Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        frames.frame(index).to_vec(),
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::all(),
    )
}

/// Draws a video NFT's player output once the video has told its size, and sizes the frame each
/// time that changes. Until then the frame stays black rather than showing the player's
/// placeholder.
fn bind_nft_video(
    mut commands: Commands,
    q: Query<
        (Entity, &VideoTextureOutput, &MeshMaterial3d<SceneMaterial>),
        (With<NftVideo>, Changed<VideoTextureOutput>),
    >,
    mut materials: ResMut<Assets<SceneMaterial>>,
    images: Res<Assets<Image>>,
) {
    for (ent, output, material) in q.iter() {
        // the player's placeholder is 8x8; a video is never drawn smaller than 16x16
        if images
            .get(output.0.id())
            .is_none_or(|image| image.width() < 16 || image.height() < 16)
        {
            continue;
        }
        if let Some(material) = materials.get_mut(material.id()) {
            material.base.base_color = Color::WHITE;
            material.base.base_color_texture = Some(output.0.clone());
        }
        commands.entity(ent).try_insert(NftResize(output.0.clone()));
    }
}

/// How many animations advance at once: those seen nearest the player. Each frame change
/// uploads its texture, so this bounds the uploads the way the video cap bounds decoders.
pub(crate) const MAX_ADVANCING_ANIMATIONS: usize = 4;

/// Shows each frame of an animation for its delay, looping, while the camera sees one of the
/// NFTs showing it and it is among the [`MAX_ADVANCING_ANIMATIONS`] nearest the player. Any other
/// animation holds its frame. A frame change uploads at a low priority, as video frames do.
fn animate_nft_images(
    mut q: Query<(Entity, &mut NftAnimation, &AnimationViewers)>,
    viewers: Query<(&ViewVisibility, &GlobalTransform)>,
    player: Query<&GlobalTransform, With<PrimaryUser>>,
    mut images: ResMut<Assets<Image>>,
    time: Res<Time>,
    mut nearest: Local<Vec<(FloatOrd, Entity)>>,
) {
    let player = player
        .single()
        .map(GlobalTransform::translation)
        .unwrap_or_default();
    nearest.clear();
    for (source, _, shown_by) in q.iter() {
        let distance = shown_by
            .0
            .iter()
            .filter_map(|viewer| viewers.get(*viewer).ok())
            .filter(|(visible, _)| visible.get())
            .map(|(_, transform)| FloatOrd(transform.translation().distance(player)))
            .min();
        if let Some(distance) = distance {
            nearest.push((distance, source));
        }
    }
    nearest.sort_unstable();
    nearest.truncate(MAX_ADVANCING_ANIMATIONS);

    for (_, source) in nearest.iter() {
        let Ok((_, mut animation, _)) = q.get_mut(*source) else {
            continue;
        };
        let animation = &mut *animation;
        let start = animation.index;
        animation.index = advance(
            &animation.frames,
            animation.index,
            &mut animation.shown_for,
            time.delta(),
        );
        if animation.index == start {
            continue;
        }
        let Some(image) = images.get_mut(animation.image.id()) else {
            continue;
        };
        let frame = animation.frames.frame(animation.index);
        match image.data.as_mut() {
            Some(data) if data.len() == frame.len() => data.copy_from_slice(frame),
            _ => image.data = Some(frame.to_vec()),
        }
        image.transfer_priority = RenderAssetTransferPriority::Priority(-2);
    }
}

/// The frame shown after `delta` more time, from `index` shown for `shown_for`. A hitch longer
/// than the whole loop restarts the current frame rather than replaying every frame it missed.
fn advance(
    frames: &AnimatedFrames,
    mut index: usize,
    shown_for: &mut Duration,
    delta: Duration,
) -> usize {
    *shown_for += delta;
    for _ in 0..frames.len() {
        if *shown_for < frames.delay(index) {
            return index;
        }
        *shown_for -= frames.delay(index);
        index = (index + 1) % frames.len();
    }
    *shown_for = Duration::ZERO;
    index
}

#[derive(Component)]
pub struct NftResize(Handle<Image>);

fn resize_nft(
    mut commands: Commands,
    q: Query<(Entity, &ChildOf, &NftResize)>,
    images: Res<Assets<Image>>,
    mut transforms: Query<&mut Transform, With<NftShapeMarker>>,
) {
    for (ent, parent, resize) in q.iter() {
        if let Some(image) = images.get(resize.0.id()) {
            let max_dim = image.width().max(image.height()) as f32 * 2.0;
            let w = image.width() as f32 / max_dim;
            let h = image.height() as f32 / max_dim;

            if let Ok(mut transform) = transforms.get_mut(parent.parent()) {
                transform.scale = Vec3::new(w, h, 1.0);
            }

            commands.entity(ent).remove::<NftResize>();
        }
    }
}

static NFTSHAPE_LOOKUP: Lazy<HashMap<NftFrameType, Option<&'static str>>> = Lazy::new(|| {
    use NftFrameType::*;
    HashMap::from_iter([
        (NftClassic, Some("embedded://nft_shapes/Classic.glb")),
        (
            NftBaroqueOrnament,
            Some("embedded://nft_shapes/Baroque_Ornament.glb"),
        ),
        (
            NftDiamondOrnament,
            Some("embedded://nft_shapes/Diamond_Ornament.glb"),
        ),
        (
            NftMinimalWide,
            Some("embedded://nft_shapes/Minimal_Wide.glb"),
        ),
        (
            NftMinimalGrey,
            Some("embedded://nft_shapes/Minimal_Grey.glb"),
        ),
        (NftBlocky, Some("embedded://nft_shapes/Blocky.glb")),
        (NftGoldEdges, Some("embedded://nft_shapes/Gold_Edges.glb")),
        (NftGoldCarved, Some("embedded://nft_shapes/Gold_Carved.glb")),
        (NftGoldWide, Some("embedded://nft_shapes/Gold_Wide.glb")),
        (
            NftGoldRounded,
            Some("embedded://nft_shapes/Gold_Rounded.glb"),
        ),
        (
            NftMetalMedium,
            Some("embedded://nft_shapes/Metal_Medium.glb"),
        ),
        (NftMetalWide, Some("embedded://nft_shapes/Metal_Wide.glb")),
        (NftMetalSlim, Some("embedded://nft_shapes/Metal_Slim.glb")),
        (
            NftMetalRounded,
            Some("embedded://nft_shapes/Metal_Rounded.glb"),
        ),
        (NftPins, Some("embedded://nft_shapes/Pins.glb")),
        (
            NftMinimalBlack,
            Some("embedded://nft_shapes/Minimal_Black.glb"),
        ),
        (
            NftMinimalWhite,
            Some("embedded://nft_shapes/Minimal_White.glb"),
        ),
        (NftTape, Some("embedded://nft_shapes/Tape.glb")),
        (NftWoodSlim, Some("embedded://nft_shapes/Wood_Slim.glb")),
        (NftWoodWide, Some("embedded://nft_shapes/Wood_Wide.glb")),
        (NftWoodTwigs, Some("embedded://nft_shapes/Wood_Twigs.glb")),
        (NftCanvas, Some("embedded://nft_shapes/Canvas.glb")),
        (NftNone, None),
    ])
});

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::gif::GifEncoder, Delay, Frame, Rgba, RgbaImage};

    /// Three 4x4 frames showing 100, 200 and 300 ms.
    fn frames() -> AnimatedFrames {
        let mut gif = Vec::new();
        GifEncoder::new(&mut gif)
            .encode_frames([100, 200, 300].into_iter().enumerate().map(|(i, ms)| {
                Frame::from_parts(
                    RgbaImage::from_pixel(4, 4, Rgba([i as u8 * 80, 0, 0, 255])),
                    0,
                    0,
                    Delay::from_numer_denom_ms(ms, 1),
                )
            }))
            .unwrap();
        media::decode_animation(&gif, media::ANIMATION_FRAME_BUDGET, &AtomicBool::new(false))
            .unwrap()
    }

    #[test]
    fn each_frame_shows_for_its_delay_and_the_animation_loops() {
        let frames = frames();
        let mut shown_for = Duration::ZERO;
        let ms = Duration::from_millis;
        assert_eq!(advance(&frames, 0, &mut shown_for, ms(99)), 0);
        assert_eq!(advance(&frames, 0, &mut shown_for, ms(1)), 1);
        assert_eq!(advance(&frames, 1, &mut shown_for, ms(450)), 2);
        assert_eq!(shown_for, ms(250));
        assert_eq!(advance(&frames, 2, &mut shown_for, ms(50)), 0);
    }

    #[test]
    fn nfts_with_one_url_share_its_animation_until_the_last_goes() {
        let mut world = World::new();
        world.init_resource::<AnimationSources>();
        let url = Url::parse("https://example.org/a.gif").unwrap();
        let source = world
            .spawn((AnimationSource(url.clone()), AnimationQueued))
            .id();
        world
            .resource_mut::<AnimationSources>()
            .0
            .insert(url.clone(), source);
        let first = world.spawn(ShowsAnimation(source)).id();
        let second = world.spawn(ShowsAnimation(source)).id();

        world.despawn(first);
        world.run_system_cached(drop_unshown_animations).unwrap();
        assert!(world.get_entity(source).is_ok());

        world.despawn(second);
        world.run_system_cached(drop_unshown_animations).unwrap();
        assert!(world.get_entity(source).is_err());
        assert!(world.resource::<AnimationSources>().0.is_empty());
    }

    /// A task that has already finished with `value`.
    fn ready<T: Send + 'static>(value: T) -> Task<T> {
        let task = IoTaskPool::get_or_init(bevy::tasks::TaskPool::new).spawn(async move { value });
        while !task.is_finished() {
            std::thread::yield_now();
        }
        task
    }

    fn url(path: &str) -> Url {
        Url::parse(&format!("https://example.org/{path}")).unwrap()
    }

    fn world() -> World {
        IoTaskPool::get_or_init(bevy::tasks::TaskPool::new);
        let mut world = World::new();
        world.init_resource::<AnimationSources>();
        world.init_resource::<AnimationBudget>();
        world.init_resource::<NftHttpClient>();
        world.init_resource::<Assets<Image>>();
        world.init_resource::<Assets<SceneMaterial>>();
        world
    }

    /// An NFT showing its still, whose probe of `path` answered `kind`.
    fn probed_nft(world: &mut World, path: &str, kind: Result<ContentKind, ProbeError>) -> Entity {
        let root = world.spawn_empty().id();
        let material = world
            .resource_mut::<Assets<SceneMaterial>>()
            .add(SceneMaterial {
                base: StandardMaterial::default(),
                extension: SceneBound::new(&Default::default(), Default::default()),
            });
        world
            .spawn((
                SceneEntity {
                    root,
                    scene_id: dcl_types::SceneId::DUMMY,
                    id: dcl_component::SceneEntityId::ROOT,
                },
                NftStill,
                MeshMaterial3d(material),
                NftProbe {
                    task: ready(kind),
                    image_url: url(path),
                },
            ))
            .id()
    }

    fn source_of(world: &World, nft: Entity) -> Option<Entity> {
        world.get::<ShowsAnimation>(nft).map(|shows| shows.0)
    }

    #[test]
    fn nfts_probed_together_share_one_animation_source() {
        let mut world = world();
        let first = probed_nft(&mut world, "a.gif", Ok(ContentKind::Animatable));
        let second = probed_nft(&mut world, "a.gif", Ok(ContentKind::Animatable));
        let other = probed_nft(&mut world, "b.webp", Ok(ContentKind::Animatable));
        world.run_system_cached(apply_nft_probe).unwrap();

        let source = source_of(&world, first).unwrap();
        assert_eq!(source_of(&world, second), Some(source));
        assert_ne!(source_of(&world, other), Some(source));
        assert!(world.entity(source).contains::<AnimationQueued>());
        // the still shows until the animation is decoded
        assert!(world.entity(first).contains::<NftStill>());
        assert!(world.get::<NftProbe>(first).is_none());
    }

    #[test]
    fn a_source_no_nft_shows_is_replaced_not_joined() {
        let mut world = world();
        let leaving = probed_nft(&mut world, "a.gif", Ok(ContentKind::Animatable));
        world.run_system_cached(apply_nft_probe).unwrap();
        let old = source_of(&world, leaving).unwrap();
        world.despawn(leaving);
        world.flush();

        // in the frame the old source is dropped, another NFT of the URL finishes its probe
        let joining = probed_nft(&mut world, "a.gif", Ok(ContentKind::Animatable));
        world.run_system_cached(apply_nft_probe).unwrap();
        world.run_system_cached(drop_unshown_animations).unwrap();

        let new = source_of(&world, joining).unwrap();
        assert_ne!(new, old);
        assert!(world.get_entity(old).is_err());
        assert!(world.get_entity(new).is_ok());
        assert_eq!(
            world.resource::<AnimationSources>().0.get(&url("a.gif")),
            Some(&new)
        );
    }

    #[test]
    fn a_video_swaps_the_still_for_a_black_frame_and_an_engine_player() {
        let mut world = world();
        let nft = probed_nft(&mut world, "a.mp4", Ok(ContentKind::Video));
        world.run_system_cached(apply_nft_probe).unwrap();

        let entity = world.entity(nft);
        assert!(entity.contains::<NftVideo>() && entity.contains::<EngineVideo>());
        assert!(!entity.contains::<NftStill>());
        let material = entity.get::<MeshMaterial3d<SceneMaterial>>().unwrap().id();
        let material = world
            .resource::<Assets<SceneMaterial>>()
            .get(material)
            .unwrap();
        assert_eq!(material.base.base_color, Color::BLACK);
        assert!(material.base.base_color_texture.is_none());
    }

    #[test]
    fn a_still_or_a_failed_probe_keeps_the_still() {
        let mut world = world();
        let still = probed_nft(&mut world, "a.png", Ok(ContentKind::Still));
        let failed = probed_nft(&mut world, "b.gif", Err(ProbeError::NoContentType));
        world.run_system_cached(apply_nft_probe).unwrap();
        for nft in [still, failed] {
            let entity = world.entity(nft);
            assert!(entity.contains::<NftStill>());
            assert!(!entity.contains::<ShowsAnimation>() && !entity.contains::<NftVideo>());
        }
    }

    #[test]
    fn only_the_load_slots_start_downloading() {
        let mut world = world();
        // a refused address, so the downloads end without a network
        for port in 0..=MAX_ANIMATION_LOADS {
            let source = Url::parse(&format!("http://127.0.0.1:9/{port}.gif")).unwrap();
            world.spawn((AnimationSource(source), AnimationQueued));
        }
        world.run_system_cached(load_animations).unwrap();
        let fetching = world.query::<&AnimationFetching>().iter(&world).count();
        let queued = world.query::<&AnimationQueued>().iter(&world).count();
        assert_eq!((fetching, queued), (MAX_ANIMATION_LOADS, 1));
    }

    fn decoded(world: &mut World, result: Result<AnimatedFrames, NotAnimated>) -> Entity {
        world
            .spawn((
                AnimationSource(url("a.gif")),
                AnimationDecoding {
                    task: ready(result),
                    cancelled: Default::default(),
                },
            ))
            .id()
    }

    #[test]
    fn a_decode_animates_shows_still_past_the_budget_or_fails() {
        let mut world = world();
        let animated = decoded(&mut world, Ok(frames()));
        let failed = decoded(&mut world, Err(NotAnimated::SingleFrame));
        world.run_system_cached(load_animations).unwrap();
        assert!(world.entity(animated).contains::<NftAnimation>());
        assert!(world.entity(failed).contains::<AnimationFailed>());

        // with the rest of the budget held elsewhere, the next one shows its first frame
        let budget = world.resource::<AnimationBudget>().clone();
        let _held = budget
            .reserve(media::ANIMATION_TOTAL_BUDGET - budget.held() - frames().bytes() + 1)
            .unwrap();
        let shown_still = decoded(&mut world, Ok(frames()));
        world.run_system_cached(load_animations).unwrap();
        assert!(world
            .entity(shown_still)
            .contains::<NftAnimationShownStill>());
    }

    #[test]
    fn dropping_a_decode_cancels_it() {
        let mut world = world();
        let source = decoded(&mut world, Err(NotAnimated::SingleFrame));
        let cancelled = world
            .get::<AnimationDecoding>(source)
            .unwrap()
            .cancelled
            .clone();
        world.despawn(source);
        assert!(cancelled.load(Ordering::Relaxed));
    }

    #[test]
    fn viewers_take_the_animation_image_or_keep_the_still_when_it_fails() {
        let mut world = world();
        let animated = decoded(&mut world, Ok(frames()));
        let failed = decoded(&mut world, Err(NotAnimated::OverBudget));
        world.run_system_cached(load_animations).unwrap();

        let showing = probed_nft(&mut world, "a.gif", Ok(ContentKind::Animatable));
        let keeping = probed_nft(&mut world, "b.gif", Ok(ContentKind::Animatable));
        world
            .entity_mut(showing)
            .remove::<NftProbe>()
            .insert(ShowsAnimation(animated));
        world
            .entity_mut(keeping)
            .remove::<NftProbe>()
            .insert(ShowsAnimation(failed));
        world.run_system_cached(show_animations).unwrap();

        let image = world.get::<NftAnimation>(animated).unwrap().image.id();
        let material = world
            .get::<MeshMaterial3d<SceneMaterial>>(showing)
            .unwrap()
            .id();
        let texture = world
            .resource::<Assets<SceneMaterial>>()
            .get(material)
            .unwrap();
        assert_eq!(
            texture.base.base_color_texture.as_ref().map(Handle::id),
            Some(image)
        );
        assert!(!world.entity(showing).contains::<NftStill>());
        assert!(world.entity(keeping).contains::<NftStill>());
        assert!(!world.entity(keeping).contains::<ShowsAnimation>());
    }

    #[test]
    fn only_the_nearest_seen_animations_advance() {
        let mut world = world();
        world.spawn((PrimaryUser::default(), GlobalTransform::default()));
        let mut time = Time::<()>::default();
        time.advance_by(Duration::from_millis(150));
        world.insert_resource(time);

        // one more seen animation than advance at once, nearest first, and one nobody sees
        let mut spawn = |distance: f32, seen: bool| {
            let frames = frames();
            let image = world
                .resource_mut::<Assets<Image>>()
                .add(frame_image(&frames, 0));
            let reservation = world
                .resource::<AnimationBudget>()
                .reserve(frames.bytes())
                .unwrap();
            let source = world
                .spawn(NftAnimation {
                    frames,
                    image,
                    index: 0,
                    shown_for: Duration::ZERO,
                    _reservation: reservation,
                })
                .id();
            let mut visibility = ViewVisibility::default();
            if seen {
                visibility.set();
            }
            world.spawn((
                ShowsAnimation(source),
                visibility,
                GlobalTransform::from_translation(Vec3::X * distance),
            ));
            source
        };
        let seen: Vec<Entity> = (0..=MAX_ADVANCING_ANIMATIONS)
            .map(|i| spawn(1.0 + i as f32, true))
            .collect();
        let unseen = spawn(0.5, false);

        world.run_system_cached(animate_nft_images).unwrap();
        let index =
            |world: &World, source: Entity| world.get::<NftAnimation>(source).unwrap().index;
        assert!(seen[..MAX_ADVANCING_ANIMATIONS]
            .iter()
            .all(|source| index(&world, *source) == 1));
        assert_eq!(index(&world, seen[MAX_ADVANCING_ANIMATIONS]), 0);
        assert_eq!(index(&world, unseen), 0);
    }

    #[test]
    fn a_hitch_longer_than_the_loop_restarts_the_frame_it_reached() {
        let frames = frames();
        let mut shown_for = Duration::ZERO;
        let index = advance(&frames, 1, &mut shown_for, Duration::from_secs(5));
        assert_eq!(index, 1);
        assert_eq!(shown_for, Duration::ZERO);
    }
}
