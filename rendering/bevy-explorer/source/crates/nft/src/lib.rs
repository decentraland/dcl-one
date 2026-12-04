#![forbid(unsafe_code)]

pub mod asset_source;
mod diagnostics;
mod extended_image_loader;
mod media;

use std::{
    f32::consts::{FRAC_PI_2, PI},
    path::PathBuf,
    time::Duration,
};

use asset_source::{Nft, NftLoader};
use av::{EngineVideo, VideoPlayer};
use bevy::{
    asset::{LoadState, RenderAssetUsages},
    gltf::{Gltf, GltfMaterialName},
    platform::collections::{hash_map::Entry, HashMap, HashSet},
    prelude::*,
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
    scene::InstanceId,
    tasks::{IoTaskPool, Task},
};
use common::{
    sets::SceneSets,
    structs::AppConfig,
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
use media::{AnimatedFrames, AnimationBudget, AnimationReservation, NftMedia, ProbeError};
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
                apply_nft_media,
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

/// The probe of an NFT's `image_url`, and that URL.
#[derive(Component)]
pub(crate) struct NftProbe {
    task: Task<Result<NftMedia, ProbeError>>,
    image_url: Url,
}

/// An NFT drawn as a still image.
#[derive(Component)]
pub(crate) struct NftStill;

/// An animated NFT drawn as its first frame, because the animations together would pass
/// [`media::ANIMATION_TOTAL_BUDGET`].
#[derive(Component)]
pub(crate) struct NftAnimationShownStill;

/// An NFT whose `image_url` is a video, played by an engine video player on this entity.
#[derive(Component)]
pub(crate) struct NftVideo;

/// An animation's frames, the image they are drawn into, and the bytes they hold.
#[derive(Component)]
pub(crate) struct NftAnimation {
    frames: AnimatedFrames,
    image: Handle<Image>,
    index: usize,
    shown_for: Duration,
    _reservation: AnimationReservation,
}

fn load_nft(
    mut commands: Commands,
    q: Query<(Entity, &NftLoading)>,
    asset_server: Res<AssetServer>,
    nfts: Res<Assets<Nft>>,
) {
    for (ent, nft) in q.iter() {
        let Some(nft) = nfts.get(nft.0.id()) else {
            if let LoadState::Failed(_) = asset_server.load_state(nft.0.id()) {
                debug!("nft failed");
                commands.entity(ent).remove::<NftLoading>();
            } else {
                debug!("waiting for nft");
            }
            continue;
        };
        commands.entity(ent).remove::<NftLoading>();

        let image_url = match Url::parse(&nft.image_url) {
            Ok(url) => url,
            Err(e) => {
                debug!("nft image url {:?}: {e}", nft.image_url);
                continue;
            }
        };
        // what the image url holds decides how it is drawn
        let task =
            IoTaskPool::get().spawn_compat(media::probe(reqwest_client(), image_url.clone()));
        commands
            .entity(ent)
            .try_insert(NftProbe { task, image_url });
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_nft_media(
    mut commands: Commands,
    mut q: Query<(Entity, &SceneEntity, &mut NftProbe)>,
    asset_server: Res<AssetServer>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<SceneMaterial>>,
    mut images: ResMut<Assets<Image>>,
    mut mesh: Local<Option<Handle<Mesh>>>,
    scenes: Query<&RendererSceneContext>,
    config: Res<AppConfig>,
    animation_budget: Res<AnimationBudget>,
) {
    for (ent, scene_ent, mut probe) in q.iter_mut() {
        let Some(media) = probe.task.complete() else {
            continue;
        };
        commands.entity(ent).remove::<NftProbe>();
        let media = media.unwrap_or_else(|e| {
            debug!("nft media {}: {e}; drawn as a still image", probe.image_url);
            NftMedia::Still
        });

        let Ok(bounds) = scenes
            .get(scene_ent.root)
            .map(|ctx| ctx.scene_bounds.clone())
        else {
            continue;
        };

        let (texture, base_color) = match media {
            NftMedia::Still => {
                let ipfs_path = IpfsPath::new_from_url(probe.image_url.as_str(), "image");
                let h_image: Handle<Image> = asset_server.load(PathBuf::from(&ipfs_path));
                commands
                    .entity(ent)
                    .try_insert((NftStill, NftResize(h_image.clone())));
                (Some(h_image), Color::WHITE)
            }
            NftMedia::Animated(frames) => {
                let h_image = images.add(frame_image(&frames, 0));
                commands.entity(ent).try_insert(NftResize(h_image.clone()));
                match animation_budget.reserve(frames.bytes()) {
                    Some(reservation) => commands.entity(ent).try_insert(NftAnimation {
                        frames,
                        image: h_image.clone(),
                        index: 0,
                        shown_for: Duration::ZERO,
                        _reservation: reservation,
                    }),
                    None => commands.entity(ent).try_insert(NftAnimationShownStill),
                };
                (Some(h_image), Color::WHITE)
            }
            NftMedia::Video(url) => {
                // an NFT plays looped at full volume; the player keeps it silent outside its scene
                commands.entity(ent).try_insert((
                    VideoPlayer::from(PbVideoPlayer {
                        src: url.into(),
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
                (None, Color::BLACK)
            }
        };

        commands.entity(ent).try_insert((
            Transform::from_translation(Vec3::Z * 0.03),
            Mesh3d(
                mesh.get_or_insert_with(|| meshes.add(Rectangle::default()))
                    .clone(),
            ),
            MeshMaterial3d(materials.add(SceneMaterial {
                base: StandardMaterial {
                    base_color,
                    base_color_texture: texture,
                    alpha_mode: AlphaMode::Blend,
                    ..Default::default()
                },
                extension: SceneBound::new(&bounds, config.graphics.oob),
            })),
        ));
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

/// Shows each frame of an animation for its delay, looping, while the camera sees its NFT. An
/// unseen animation holds its frame until it is seen again.
fn animate_nft_images(
    mut q: Query<(&mut NftAnimation, &ViewVisibility)>,
    mut images: ResMut<Assets<Image>>,
    time: Res<Time>,
) {
    for (mut animation, visibility) in q.iter_mut() {
        if !visibility.get() {
            continue;
        }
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
        media::decode_animation(&gif, media::ANIMATION_FRAME_BUDGET).unwrap()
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
    fn a_hitch_longer_than_the_loop_restarts_the_frame_it_reached() {
        let frames = frames();
        let mut shown_for = Duration::ZERO;
        let index = advance(&frames, 1, &mut shown_for, Duration::from_secs(5));
        assert_eq!(index, 1);
        assert_eq!(shown_for, Duration::ZERO);
    }
}
