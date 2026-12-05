#![forbid(unsafe_code)]

use bevy::{
    asset::RenderAssetTransferPriority,
    diagnostic::FrameCount,
    math::Vec3A,
    pbr::{ExtendedMaterial, MaterialExtension, NotShadowCaster},
    platform::collections::{HashMap, HashSet},
    prelude::*,
    render::{
        camera::{CameraProjection, RenderTarget, RenderTargetInfo},
        primitives::Aabb,
        render_asset::RenderAssetUsages,
        render_resource::{
            AsBindGroup, Extent3d, ShaderRef, TextureDimension, TextureFormat, TextureUsages,
        },
        renderer::RenderCapabilities,
        view::RenderLayers,
    },
    transform::TransformSystem,
    ui::UiSystem,
};
use boimp::bake::{ImposterBakeMaterialExtension, STANDARD_BAKE_HANDLE};
use common::{sets::SceneSets, structs::AppConfig, util::TryPushChildrenEx};
use scene_material::{MaterialExtPlugin, SceneBound, SceneBounds, SceneMaterial};

pub struct WorldUiPlugin;

impl Plugin for WorldUiPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(MaterialExtPlugin::<TextShapeMaterial>::default());

        app.init_resource::<WorldUiQuadMesh>();
        app.add_systems(Update, add_worldui_materials.in_set(SceneSets::PostLoop));
        app.add_systems(
            PostUpdate,
            update_worldui_materials
                .after(UiSystem::Layout)
                .after(TransformSystem::TransformPropagate),
        );
    }
}

#[derive(Component)]
pub struct WorldUiRenderTarget(Handle<Image>);

/// shared unit-quad mesh: the shader positions/scales it, so one asset serves every text shape
#[derive(Resource)]
pub struct WorldUiQuadMesh(pub Handle<Mesh>);

impl FromWorld for WorldUiQuadMesh {
    fn from_world(world: &mut World) -> Self {
        let mut meshes = world.resource_mut::<Assets<Mesh>>();
        Self(meshes.add(bevy::math::primitives::Rectangle::default().mesh()))
    }
}

/// conservative culling bounds from the same TextQuadData the vertex shader uses:
/// |x| <= (0.5+|halign|)*region_w/ppm, |y| <= ((0.5+|valign|)*region_h+|add_y_pix|)/ppm.
/// billboarded quads rotate freely around the origin, so use a half-diagonal cube;
/// the shader applies the entity's x/y scale, so culling (which transforms this aabb
/// by the full model) agrees and no extra padding is needed.
fn world_ui_quad_aabb(data: &TextQuadData) -> Aabb {
    let region = (data.uvs.zw() - data.uvs.xy()).abs();
    let pix_per_m = data.pix_per_m.abs().max(1e-3);
    let half_x = (0.5 + data.halign.abs()) * region.x / pix_per_m;
    let half_y = ((0.5 + data.valign.abs()) * region.y + data.add_y_pix.abs()) / pix_per_m;
    if data.vertex_billboard != 0 {
        let radius = (half_x * half_x + half_y * half_y).sqrt();
        Aabb {
            center: Vec3A::ZERO,
            half_extents: Vec3A::splat(radius.max(0.01)),
        }
    } else {
        Aabb {
            center: Vec3A::ZERO,
            half_extents: Vec3A::new(half_x.max(0.01), half_y.max(0.01), 0.01),
        }
    }
}

#[derive(Component)]
pub struct WorldUi {
    pub dbg: String,
    pub pix_per_m: f32,
    pub valign: f32,
    pub halign: f32,
    pub add_y_pix: f32,
    pub bounds: SceneBounds,
    pub view: Entity,
    pub ui_node: Entity,
    pub vertex_billboard: bool,
    pub blend_mode: AlphaMode,
}

pub fn spawn_world_ui_view(
    commands: &mut Commands,
    images: &mut Assets<Image>,
    existing_image: Option<&Handle<Image>>,
) -> (Entity, Handle<Image>) {
    let image = existing_image.cloned().unwrap_or_else(|| {
        let mut image = Image::new_fill(
            Extent3d {
                width: 16,
                height: 16,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            &[0, 0, 0, 0],
            TextureFormat::Bgra8UnormSrgb,
            RenderAssetUsages::all(),
        );
        image.data = None;
        image.texture_descriptor.usage |= TextureUsages::RENDER_ATTACHMENT;
        image.transfer_priority = RenderAssetTransferPriority::Immediate;
        images.add(image)
    });

    let camera = commands
        .spawn((
            WorldUiRenderTarget(image.clone()),
            Camera2d,
            // this camera only renders ui; keep world entities out of its visibility pass
            RenderLayers::none(),
            Camera {
                target: RenderTarget::Image(image.clone().into()),
                order: -1,
                is_active: true,
                clear_color: bevy::render::camera::ClearColorConfig::Custom(Color::NONE),
                ..Default::default()
            },
        ))
        .id();
    debug!("spawn");

    (camera, image)
}

/// Point a camera's computed target at `size` now, as bevy's `camera_system` would next frame.
/// Render targets grow after ui layout, and `camera_system` runs before it, so without this
/// the frame that first renders into the grown image has its main texture, ui projection and
/// final blit sized to the old image, and everything sampling the image sees a stretched frame.
pub fn set_camera_target_size(camera: &mut Camera, projection: &mut Projection, size: UVec2) {
    let scale_factor = match &camera.target {
        RenderTarget::Image(target) => target.scale_factor.0,
        _ => 1.0,
    };
    camera.computed.target_info = Some(RenderTargetInfo {
        physical_size: size,
        scale_factor,
    });
    if let Some(size) = camera.logical_viewport_size() {
        if size.x != 0.0 && size.y != 0.0 {
            projection.update(size.x, size.y);
            camera.computed.clip_from_view = projection.get_clip_from_view();
        }
    }
}

#[derive(Component)]
pub struct WorldUiMaterialRef(AssetId<TextShapeMaterial>, AssetId<Image>);

pub fn add_worldui_materials(
    mut commands: Commands,
    q: Query<(Entity, &WorldUi, Option<&Children>), Changed<WorldUi>>,
    quad_mesh: Res<WorldUiQuadMesh>,
    mut materials: ResMut<Assets<TextShapeMaterial>>,
    config: Res<AppConfig>,
    targets: Query<&WorldUiRenderTarget>,
    mats: Query<&MeshMaterial3d<TextShapeMaterial>>,
    frame: Res<FrameCount>,
) {
    for (ent, wui, maybe_children) in q.iter() {
        let Ok(target) = targets.get(wui.view) else {
            warn!("world ui view not found");
            continue;
        };

        let material_data = TextQuadData {
            uvs: Vec4::ZERO,
            valign: wui.valign,
            halign: wui.halign,
            pix_per_m: wui.pix_per_m,
            add_y_pix: wui.add_y_pix,
            vertex_billboard: if wui.vertex_billboard { 1 } else { 0 },
            _pad0: 0,
            _pad1: 0,
            _pad2: 0,
        };

        let quad_aabb = world_ui_quad_aabb(&material_data);

        let material = materials.add(TextShapeMaterial {
            base: SceneMaterial {
                base: StandardMaterial {
                    base_color: Color::WHITE,
                    base_color_texture: Some(target.0.clone()),
                    unlit: true,
                    alpha_mode: wui.blend_mode,
                    ..Default::default()
                },
                extension: SceneBound::new(&wui.bounds, config.graphics.oob),
            },
            extension: TextQuad {
                data: material_data,
            },
        });

        commands
            .entity(wui.ui_node)
            .try_insert(WorldUiMaterialRef(material.id(), target.0.id()));

        let quad = commands
            .spawn((
                Mesh3d(quad_mesh.0.clone()),
                MeshMaterial3d(material),
                NotShadowCaster,
                quad_aabb,
            ))
            .id();

        // remove previous quads
        if let Some(children) = maybe_children {
            for &child in children {
                if mats.get(child).is_ok() {
                    commands.entity(child).despawn();
                }
            }
        }

        debug!("[{}] wui {} -> {:?}", frame.0, wui.dbg, wui.ui_node);

        commands.entity(ent).try_push_children(&[quad]);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TargetResize {
    pub new_size: UVec2,
    pub truncated: bool,
}

pub fn plan_target_resize(
    old_size: UVec2,
    req_size: UVec2,
    max_size: UVec2,
) -> Option<TargetResize> {
    let new_size = req_size.min(max_size).max(old_size);
    if new_size == old_size {
        return None;
    }
    Some(TargetResize {
        new_size,
        truncated: req_size.cmpgt(max_size).any(),
    })
}

pub fn update_worldui_materials(
    changed: Query<
        &WorldUiMaterialRef,
        Or<(
            Changed<WorldUiMaterialRef>,
            Changed<ComputedNode>,
            Changed<GlobalTransform>,
        )>,
    >,
    all: Query<(Entity, &WorldUiMaterialRef, &ComputedNode, &GlobalTransform)>,
    quads: Query<(&MeshMaterial3d<TextShapeMaterial>, &mut Aabb)>,
    mats: ResMut<Assets<TextShapeMaterial>>,
    images: ResMut<Assets<Image>>,
    cameras: Query<(&mut Camera, &mut Projection, &WorldUiRenderTarget)>,
    frame: Res<FrameCount>,
    render_device: Res<RenderCapabilities>,
    prev_changed_targets: Local<HashSet<AssetId<Image>>>,
) {
    update_worldui_materials_inner(
        changed,
        all,
        quads,
        mats,
        images,
        cameras,
        frame.0,
        render_device.limits().max_texture_dimension_2d,
        prev_changed_targets,
    );
}

#[allow(clippy::too_many_arguments)]
fn update_worldui_materials_inner(
    changed: Query<
        &WorldUiMaterialRef,
        Or<(
            Changed<WorldUiMaterialRef>,
            Changed<ComputedNode>,
            Changed<GlobalTransform>,
        )>,
    >,
    all: Query<(Entity, &WorldUiMaterialRef, &ComputedNode, &GlobalTransform)>,
    mut quads: Query<(&MeshMaterial3d<TextShapeMaterial>, &mut Aabb)>,
    mut mats: ResMut<Assets<TextShapeMaterial>>,
    mut images: ResMut<Assets<Image>>,
    mut cameras: Query<(&mut Camera, &mut Projection, &WorldUiRenderTarget)>,
    frame: u32,
    max_texture_dimension_2d: u32,
    mut prev_changed_targets: Local<HashSet<AssetId<Image>>>,
) {
    let mut changed_targets = std::mem::take(&mut *prev_changed_targets);
    changed_targets.extend(changed.iter().map(|mat| mat.1));

    if changed_targets.is_empty() {
        return;
    }

    let mut target_sizes: HashMap<AssetId<Image>, UVec2> = HashMap::new();
    let mut updated_aabbs: HashMap<AssetId<TextShapeMaterial>, Aabb> = HashMap::new();

    for (ent, ref_mat, node, gt) in all.iter() {
        if !changed_targets.contains(&ref_mat.1) {
            continue;
        }

        let Some(mat) = mats.get(ref_mat.0) else {
            warn!("failed to update mat");
            continue;
        };

        let translation = gt.translation();

        let topleft = translation.xy() - node.size() / 2.0;
        let bottomright = translation.xy() + node.size() / 2.0;
        let required_uvs = Vec4::new(topleft.x, topleft.y, bottomright.x, bottomright.y);
        if mat.extension.data.uvs != required_uvs {
            let mat = mats.get_mut(ref_mat.0).unwrap();
            mat.extension.data.uvs = required_uvs;
            updated_aabbs.insert(ref_mat.0, world_ui_quad_aabb(&mat.extension.data));
        }
        debug!(
            "[{}] img {:?}, {ent:?} uvs set to {} (size: {}, translation: {})",
            frame,
            ref_mat.1,
            required_uvs,
            node.size(),
            translation.xy()
        );

        let max_extent = target_sizes.entry(ref_mat.1).or_default();
        *max_extent = max_extent.max(bottomright.ceil().as_uvec2());
    }

    if !updated_aabbs.is_empty() {
        for (mat, mut aabb) in quads.iter_mut() {
            if let Some(new_aabb) = updated_aabbs.get(&mat.id()) {
                *aabb = *new_aabb;
            }
        }
    }

    let max_size = UVec2::splat(max_texture_dimension_2d);
    *prev_changed_targets = target_sizes
        .into_iter()
        .filter_map(|(id, req_size)| {
            let Some(image) = images.get(id) else {
                warn!("no image");
                return None;
            };

            let resize = plan_target_resize(image.size(), req_size, max_size)?;
            if resize.truncated {
                warn!(
                    "too many textshapes, truncating image {} to {}",
                    req_size, max_size
                );
                // TODO: split out to separate textures
            }
            debug!("resized to {}", resize.new_size);
            images.get_mut(id).unwrap().texture_descriptor.size = Extent3d {
                width: resize.new_size.x,
                height: resize.new_size.y,
                depth_or_array_layers: 1,
            };
            for (mut camera, mut projection, target) in cameras.iter_mut() {
                if target.0.id() == id {
                    set_camera_target_size(&mut camera, &mut projection, resize.new_size);
                }
            }
            // Re-run one follow-up frame after an actual target resize so layout and UVs
            // converge against the new render target size.
            Some(id)
        })
        .collect();
}

pub type TextShapeMaterial = ExtendedMaterial<TextQuad>;

#[derive(Asset, TypePath, Clone, AsBindGroup)]
pub struct TextQuad {
    #[uniform(200)]
    pub data: TextQuadData,
}

mod decl {
    #![expect(
        dead_code,
        reason = "the ShaderType derive emits a never-called check fn per field"
    )]

    use bevy::{math::Vec4, render::render_resource::ShaderType};
    #[derive(Clone, ShaderType)]
    pub struct TextQuadData {
        pub uvs: Vec4,
        pub valign: f32,
        pub halign: f32,
        pub pix_per_m: f32,
        pub add_y_pix: f32,
        pub vertex_billboard: u32,
        pub(super) _pad0: u32,
        pub(super) _pad1: u32,
        pub(super) _pad2: u32,
    }
}
pub use decl::*;

impl MaterialExtension for TextQuad {
    type Base = SceneMaterial;

    fn vertex_shader() -> bevy::render::render_resource::ShaderRef {
        ShaderRef::Path("embedded://shaders/text_quad_vertex.wgsl".into())
    }

    fn prepass_vertex_shader() -> ShaderRef {
        ShaderRef::Path("embedded://shaders/text_quad_vertex.wgsl".into())
    }
}

impl ImposterBakeMaterialExtension for TextQuad {
    fn imposter_fragment_shader() -> bevy::render::render_resource::ShaderRef {
        STANDARD_BAKE_HANDLE.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Resource)]
    struct TestMaxTextureDim(u32);

    fn run_update_worldui(
        changed: Query<
            &WorldUiMaterialRef,
            Or<(
                Changed<WorldUiMaterialRef>,
                Changed<ComputedNode>,
                Changed<GlobalTransform>,
            )>,
        >,
        all: Query<(Entity, &WorldUiMaterialRef, &ComputedNode, &GlobalTransform)>,
        quads: Query<(&MeshMaterial3d<TextShapeMaterial>, &mut Aabb)>,
        mats: ResMut<Assets<TextShapeMaterial>>,
        images: ResMut<Assets<Image>>,
        cameras: Query<(&mut Camera, &mut Projection, &WorldUiRenderTarget)>,
        frame: Res<FrameCount>,
        max_dim: Res<TestMaxTextureDim>,
        prev_changed_targets: Local<HashSet<AssetId<Image>>>,
    ) {
        update_worldui_materials_inner(
            changed,
            all,
            quads,
            mats,
            images,
            cameras,
            frame.0,
            max_dim.0,
            prev_changed_targets,
        );
    }

    fn setup_world_ui_app(
        max_dim: u32,
    ) -> (
        App,
        Handle<Image>,
        Handle<TextShapeMaterial>,
        Entity,
        Entity,
    ) {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default()))
            .init_resource::<FrameCount>()
            .init_asset::<Image>()
            .init_asset::<TextShapeMaterial>()
            .insert_resource(TestMaxTextureDim(max_dim))
            .add_systems(Update, run_update_worldui);

        let mut image = Image::new_fill(
            Extent3d {
                width: 16,
                height: 16,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            &[0, 0, 0, 0],
            TextureFormat::Bgra8UnormSrgb,
            RenderAssetUsages::all(),
        );
        image.data = None;
        image.texture_descriptor.usage |= TextureUsages::RENDER_ATTACHMENT;
        let image_handle = app.world_mut().resource_mut::<Assets<Image>>().add(image);

        let mat_handle = app
            .world_mut()
            .resource_mut::<Assets<TextShapeMaterial>>()
            .add(TextShapeMaterial {
                base: SceneMaterial {
                    base: StandardMaterial::default(),
                    extension: SceneBound::new(&SceneBounds::default(), 0.0),
                },
                extension: TextQuad {
                    data: TextQuadData {
                        uvs: Vec4::ZERO,
                        valign: 0.0,
                        halign: 0.0,
                        pix_per_m: 100.0,
                        add_y_pix: 0.0,
                        vertex_billboard: 0,
                        _pad0: 0,
                        _pad1: 0,
                        _pad2: 0,
                    },
                },
            });

        let camera = app
            .world_mut()
            .spawn((
                WorldUiRenderTarget(image_handle.clone()),
                Camera {
                    target: RenderTarget::Image(image_handle.clone().into()),
                    ..Default::default()
                },
                Projection::Orthographic(OrthographicProjection::default_2d()),
            ))
            .id();

        let ui_node = app
            .world_mut()
            .spawn((
                WorldUiMaterialRef(mat_handle.id(), image_handle.id()),
                ComputedNode::default(),
                GlobalTransform::IDENTITY,
            ))
            .id();

        // Drain initial AssetEvent::Added events so tests observe only update mutations.
        app.world_mut()
            .resource_mut::<Events<AssetEvent<Image>>>()
            .clear();
        app.world_mut()
            .resource_mut::<Events<AssetEvent<TextShapeMaterial>>>()
            .clear();

        (app, image_handle, mat_handle, camera, ui_node)
    }

    fn set_ui_extent(app: &mut App, ui_node: Entity, width: f32, height: f32) {
        let node = ComputedNode {
            size: Vec2::new(width, height),
            ..Default::default()
        };
        app.world_mut().entity_mut(ui_node).insert((
            node,
            GlobalTransform::from_translation(Vec3::new(width * 0.5, height * 0.5, 0.0)),
        ));
    }

    fn count_image_modified(app: &mut App, id: AssetId<Image>) -> usize {
        let events = app.world().resource::<Events<AssetEvent<Image>>>();
        let mut reader = events.get_cursor();
        let count = reader
            .read(events)
            .filter(|ev| matches!(ev, AssetEvent::Modified { id: ev_id } if *ev_id == id))
            .count();
        app.world_mut()
            .resource_mut::<Events<AssetEvent<Image>>>()
            .clear();
        count
    }

    #[test]
    fn plan_target_resize_handles_growth_cap_and_steady_state() {
        let max_size = UVec2::splat(256);

        assert_eq!(
            plan_target_resize(UVec2::new(16, 16), UVec2::new(128, 64), max_size),
            Some(TargetResize {
                new_size: UVec2::new(128, 64),
                truncated: false,
            })
        );
        assert_eq!(
            plan_target_resize(UVec2::new(128, 64), UVec2::new(128, 64), max_size),
            None
        );

        // Exact cap resizes without truncation, and repeating the exact cap is a no-op.
        assert_eq!(
            plan_target_resize(UVec2::new(16, 16), UVec2::new(256, 64), max_size),
            Some(TargetResize {
                new_size: UVec2::new(256, 64),
                truncated: false,
            })
        );
        assert_eq!(
            plan_target_resize(UVec2::new(256, 64), UVec2::new(256, 64), max_size),
            None
        );

        // Overgrowth past cap clamps once and stabilizes on subsequent frames.
        assert_eq!(
            plan_target_resize(UVec2::new(16, 16), UVec2::new(512, 64), max_size),
            Some(TargetResize {
                new_size: UVec2::new(256, 64),
                truncated: true,
            })
        );
        assert_eq!(
            plan_target_resize(UVec2::new(256, 64), UVec2::new(512, 64), max_size),
            None
        );

        // While X is already capped, genuine growth on Y still resizes Y.
        assert_eq!(
            plan_target_resize(UVec2::new(256, 64), UVec2::new(512, 128), max_size),
            Some(TargetResize {
                new_size: UVec2::new(256, 128),
                truncated: true,
            })
        );
        assert_eq!(
            plan_target_resize(UVec2::new(256, 128), UVec2::new(512, 128), max_size),
            None
        );
    }

    #[test]
    fn resize_requeues_once_and_stabilizes_without_image_mutation() {
        let (mut app, image_handle, _mat, camera, ui_node) = setup_world_ui_app(256);

        set_ui_extent(&mut app, ui_node, 120.0, 64.0);
        app.update();

        assert_eq!(count_image_modified(&mut app, image_handle.id()), 1);
        assert_eq!(
            app.world()
                .resource::<Assets<Image>>()
                .get(&image_handle)
                .unwrap()
                .size(),
            UVec2::new(120, 64)
        );
        assert_eq!(
            app.world()
                .get::<Camera>(camera)
                .unwrap()
                .computed
                .target_info
                .as_ref()
                .unwrap()
                .physical_size,
            UVec2::new(120, 64)
        );

        // Follow-up frame after resize converges without mutating the image again.
        app.update();
        assert_eq!(count_image_modified(&mut app, image_handle.id()), 0);

        // Steady-state frames remain quiet with no requeue or image modification.
        for _ in 0..3 {
            app.update();
            assert_eq!(count_image_modified(&mut app, image_handle.id()), 0);
        }
    }

    #[test]
    fn capped_overgrowth_and_other_axis_growth_remain_stable() {
        let (mut app, image_handle, _mat, camera, ui_node) = setup_world_ui_app(256);

        // Overgrow X past the 256 cap.
        set_ui_extent(&mut app, ui_node, 512.0, 64.0);
        app.update();
        assert_eq!(count_image_modified(&mut app, image_handle.id()), 1);
        assert_eq!(
            app.world()
                .resource::<Assets<Image>>()
                .get(&image_handle)
                .unwrap()
                .size(),
            UVec2::new(256, 64)
        );

        // Follow-up and steady-state frames must not mutate the capped image again.
        for _ in 0..3 {
            app.update();
            assert_eq!(count_image_modified(&mut app, image_handle.id()), 0);
        }

        // Further overgrowth on the already-capped axis does not mutate the image.
        set_ui_extent(&mut app, ui_node, 640.0, 64.0);
        app.update();
        assert_eq!(count_image_modified(&mut app, image_handle.id()), 0);

        // Genuine growth on the uncapped Y axis still resizes once and updates the camera.
        set_ui_extent(&mut app, ui_node, 640.0, 128.0);
        app.update();
        assert_eq!(count_image_modified(&mut app, image_handle.id()), 1);
        assert_eq!(
            app.world()
                .resource::<Assets<Image>>()
                .get(&image_handle)
                .unwrap()
                .size(),
            UVec2::new(256, 128)
        );
        assert_eq!(
            app.world()
                .get::<Camera>(camera)
                .unwrap()
                .computed
                .target_info
                .as_ref()
                .unwrap()
                .physical_size,
            UVec2::new(256, 128)
        );

        // Subsequent frames settle with zero image mutations.
        for _ in 0..2 {
            app.update();
            assert_eq!(count_image_modified(&mut app, image_handle.id()), 0);
        }
    }

    #[test]
    fn repeated_exact_cap_frames_do_not_reupload() {
        let (mut app, image_handle, _mat, _camera, ui_node) = setup_world_ui_app(256);

        set_ui_extent(&mut app, ui_node, 256.0, 256.0);
        app.update();
        assert_eq!(count_image_modified(&mut app, image_handle.id()), 1);

        for _ in 0..3 {
            set_ui_extent(&mut app, ui_node, 256.0, 256.0);
            app.update();
            assert_eq!(count_image_modified(&mut app, image_handle.id()), 0);
        }
    }
}
