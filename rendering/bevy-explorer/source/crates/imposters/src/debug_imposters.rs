use bevy::prelude::*;
use common::asset_cache::{clean_asset_cache, AssetCache};
use scene_material::imposter_light::LitImposter;

use crate::render::{DrawnImposter, SceneImposter};

#[derive(Resource, Default)]
pub(super) struct DebugImpostersEnabled(pub bool);

pub(super) struct ImposterDebugTintPlugin;

impl Plugin for ImposterDebugTintPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<DebugImpostersEnabled>()
            .init_resource::<TintedMaterials>()
            .add_systems(PostUpdate, clean_asset_cache::<TintKey, LitImposter>)
            .add_systems(
                PostUpdate,
                (
                    tag_new_tiles,
                    update_tile_colors.run_if(resource_changed::<DebugImpostersEnabled>),
                )
                    .chain(),
            );
    }
}

/// A tile's mesh: the colour it is drawn in while debugging, and its own material.
#[derive(Component)]
pub(super) struct TileDebugColor {
    color: Vec4,
    material: Handle<LitImposter>,
}

type TintKey = (AssetId<LitImposter>, [u8; 4]);
type TintedMaterials = AssetCache<TintKey, LitImposter>;

fn tint(
    cache: &mut TintedMaterials,
    material: &Handle<LitImposter>,
    color: Vec4,
    materials: &mut Assets<LitImposter>,
) -> Handle<LitImposter> {
    let Some(mut tinted) = materials.get(material).cloned() else {
        return material.clone();
    };
    let key = (material.id(), color.to_array().map(|c| (c * 255.0) as u8));
    cache.get_or_add(key, materials, || {
        tinted.extension.tint = color;
        tinted
    })
}

fn tag_new_tiles(
    mut commands: Commands,
    debug: Res<DebugImpostersEnabled>,
    tiles: Query<&SceneImposter>,
    mut meshes: Query<
        (Entity, &ChildOf, &mut MeshMaterial3d<LitImposter>),
        (Added<MeshMaterial3d<LitImposter>>, With<DrawnImposter>),
    >,
    mut tinted: ResMut<TintedMaterials>,
    mut materials: ResMut<Assets<LitImposter>>,
) {
    for (entity, parent, mut material) in &mut meshes {
        let Ok(tile) = tiles.get(parent.parent()) else {
            continue;
        };
        if tile.as_ingredient {
            continue;
        }
        // Use the tile that owns this mesh at spawn. During a pending LOD switch its
        // child may temporarily be reparented to a different tile.
        let color = tile_debug_color(tile);
        let own = material.0.clone();
        if debug.0 {
            material.0 = tint(&mut tinted, &own, color, &mut materials);
        }
        commands.entity(entity).try_insert(TileDebugColor {
            color,
            material: own,
        });
    }
}

fn update_tile_colors(
    debug: Res<DebugImpostersEnabled>,
    mut meshes: Query<(&TileDebugColor, &mut MeshMaterial3d<LitImposter>)>,
    mut tinted: ResMut<TintedMaterials>,
    mut materials: ResMut<Assets<LitImposter>>,
) {
    for (tile, mut material) in &mut meshes {
        material.0 = if debug.0 {
            tint(&mut tinted, &tile.material, tile.color, &mut materials)
        } else {
            tile.material.clone()
        };
    }
}

fn tile_debug_color(tile: &SceneImposter) -> Vec4 {
    // Coordinates are the lower corner in parcels. A one-tile step in either axis
    // produces a substantial hue change, including when adjacent tiles borrow one bake.
    let size = 1_i64 << tile.level;
    let x = i64::from(tile.parcel.x).div_euclid(size);
    let y = i64::from(tile.parcel.y).div_euclid(size);
    let hue = (5 * x + 9 * y + 11 * tile.level as i64).rem_euclid(23) as f32 * (360.0 / 23.0);
    Color::hsl(hue, 0.9, 0.6).to_linear().to_vec4().with_w(1.0)
}

#[cfg(test)]
mod tests {
    use std::{
        sync::mpsc,
        time::{Duration, Instant},
    };

    use bevy::{
        asset::RenderAssetUsages,
        core_pipeline::{
            dof::{DepthOfField, DepthOfFieldMode},
            prepass::{DepthPrepass, NormalPrepass},
        },
        pbr::NotShadowCaster,
        render::{
            camera::{RenderTarget, ScalingMode},
            gpu_readback::{Readback, ReadbackComplete},
            mesh::MeshBuilder,
            render_resource::{Extent3d, TextureDimension, TextureFormat, TextureUsages},
        },
    };
    use boimp::{GridMode, Imposter, ImposterData, ImposterRenderPlugin};
    use pipeline_test::{
        assert_web_binding_budget, compile_pipelines, headless_app, render_target,
    };
    use scene_material::imposter_light::{add_lit_imposter_plugin, ImposterLight};

    use super::*;
    use crate::{
        imposter_mesh::{ImposterMesh, ImposterProxy},
        imposter_spec::ImposterSpec,
    };

    /// Exercise the lit imposter shader and the material swap with two requests sharing one bake.
    #[test]
    #[ignore = "needs a GPU; run with --ignored"]
    fn debug_imposter_colors_render() {
        let mut app = headless_app();
        app.add_plugins((ImposterRenderPlugin, ImposterDebugTintPlugin));
        add_lit_imposter_plugin(&mut app);
        app.finish();
        app.cleanup();

        let target = render_target(&mut app);
        let world = app.world_mut();
        let mut images = world.resource_mut::<Assets<Image>>();
        images.get_mut(&target).unwrap().texture_descriptor.usage |= TextureUsages::COPY_SRC;
        let pixels = images.add(Image::new_fill(
            Extent3d {
                width: 256,
                height: 256,
                depth_or_array_layers: 1,
            },
            TextureDimension::D2,
            &[255, 255, 15, 16, 128, 128, 128, 128], // opaque white unlit texel
            TextureFormat::Rg32Uint,
            RenderAssetUsages::RENDER_WORLD,
        ));
        let spec = ImposterSpec {
            scale: 64.0,
            region_min: Vec3::new(-64.0, 0.0, -64.0),
            region_max: Vec3::new(0.0, 12.0, 0.0),
            overhang: 0.0,
        };
        let blend = Imposter {
            data: ImposterData::new(
                Vec3::ZERO,
                spec.scale,
                4,
                64,
                UVec2::ZERO,
                UVec2::splat(64),
                GridMode::Hemispherical,
                false,
                false,
                0.5,
                0.99,
            ),
            pixels: pixels.clone(),
            indices: pixels.clone(),
            indices_hi: pixels.clone(),
            depth_palette: pixels,
            alpha_mode: AlphaMode::Blend,
            vram_bytes: 0,
        };
        let masked = Imposter {
            alpha_mode: AlphaMode::Mask(0.4),
            ..blend.clone()
        };
        let imposter = world.resource_mut::<Assets<Imposter>>().add(blend.clone());
        let mut materials = world.resource_mut::<Assets<LitImposter>>();
        let masked = materials.add(ImposterLight::material(masked));
        let material = materials.add(ImposterLight::material(blend));
        for parcel_x in [-3, -2] {
            let tile = SceneImposter {
                parcel: IVec2::new(parcel_x, 1),
                level: 0,
                as_ingredient: false,
            };
            let Some((transform, ImposterProxy::Clipped(proxy))) =
                ImposterMesh::render_proxy(&spec, 2, &tile)
            else {
                panic!("expected a clipped fallback proxy");
            };
            let mesh = world.resource_mut::<Assets<Mesh>>().add(proxy.build());
            let parent = world
                .spawn((tile, Transform::default(), Visibility::default()))
                .id();
            world.spawn((
                ChildOf(parent),
                Mesh3d(mesh),
                MeshMaterial3d(material.clone()),
                DrawnImposter {
                    _imposter: imposter.clone(),
                },
                NotShadowCaster,
                transform,
            ));
        }
        // An untagged, masked imposter exercises the normal prepass without
        // affecting the two samples from the transparent fallback proxies.
        let mesh = world.resource_mut::<Assets<Mesh>>().add(Cuboid::default());
        world.spawn((
            Mesh3d(mesh),
            MeshMaterial3d(masked),
            NotShadowCaster,
            Transform::from_xyz(-32.0, 18.0, -20.0).with_scale(Vec3::splat(4.0)),
        ));
        world.spawn((
            Camera3d::default(),
            Camera {
                target: RenderTarget::Image(target.clone().into()),
                hdr: true,
                clear_color: ClearColorConfig::Custom(Color::NONE),
                ..default()
            },
            DepthPrepass,
            NormalPrepass,
            DepthOfField {
                mode: DepthOfFieldMode::Disabled,
                ..default()
            },
            Msaa::Off,
            Projection::Orthographic(OrthographicProjection {
                scaling_mode: ScalingMode::Fixed {
                    width: 32.0,
                    height: 32.0,
                },
                ..OrthographicProjection::default_3d()
            }),
            Transform::from_xyz(-32.0, 6.0, 4.0),
        ));

        compile_pipelines(&mut app);
        assert_web_binding_budget::<Imposter>(&app);
        assert_web_binding_budget::<LitImposter>(&app);
        let original = read_target(&mut app, &target);
        let original_colors = sample_colors(&original);
        assert_eq!(
            original_colors[0], original_colors[1],
            "both proxies sample one material"
        );
        assert_ne!(
            original_colors[0], original_colors[2],
            "an imposter drew on the target"
        );
        assert_ne!(
            original_colors[3], original_colors[2],
            "the masked imposter was drawn"
        );
        assert!(
            (1..255).contains(&original_colors[0][3]),
            "the proxy is translucent"
        );

        for _ in 0..2 {
            app.world_mut().resource_mut::<DebugImpostersEnabled>().0 = true;
            compile_pipelines(&mut app);
            let tinted = read_target(&mut app, &target);
            let debug = sample_colors(&tinted);
            assert_ne!(
                debug[0], debug[1],
                "neighboring requests have distinct tints"
            );
            assert_eq!(
                debug[2], original_colors[2],
                "the background retains its color"
            );
            assert_eq!(
                debug[3], original_colors[3],
                "the untagged imposter stays uncolored"
            );
            assert!(
                tinted
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .zip(original.as_chunks::<4>().0)
                    .all(|(debug, original)| debug[3] == original[3]),
                "tint preserves the entire alpha channel"
            );

            app.world_mut().resource_mut::<DebugImpostersEnabled>().0 = false;
            compile_pipelines(&mut app);
            assert_eq!(read_target(&mut app, &target), original);
        }

        // Walking away with debugging still enabled must release the copies.
        app.world_mut().resource_mut::<DebugImpostersEnabled>().0 = true;
        app.update();
        let world = app.world_mut();
        let draws: Vec<_> = world
            .query_filtered::<(Entity, &MeshMaterial3d<LitImposter>), With<TileDebugColor>>()
            .iter(world)
            .map(|(entity, material)| (entity, material.0.id()))
            .collect();
        assert_eq!(draws.len(), 2);
        for (entity, id) in &draws {
            assert_ne!(*id, material.id());
            world.despawn(*entity);
        }
        for _ in 0..5 {
            app.update();
        }
        let materials = app.world().resource::<Assets<LitImposter>>();
        assert!(draws.iter().all(|(_, id)| !materials.contains(*id)));
    }

    fn read_target(app: &mut App, target: &Handle<Image>) -> Vec<u8> {
        // Let the render schedule apply any ECS tag changes before requesting the next read.
        app.update();
        app.update();
        let (tx, rx) = mpsc::sync_channel(1);
        let readback = app
            .world_mut()
            .spawn(Readback::texture(target.clone()))
            .observe(move |event: Trigger<ReadbackComplete>| {
                let _ = tx.try_send(event.event().0.clone());
            })
            .id();
        let start = Instant::now();
        let pixels = loop {
            app.update();
            if let Ok(pixels) = rx.try_recv() {
                break pixels;
            }
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "timed out reading the GPU render target"
            );
        };
        app.world_mut().despawn(readback);
        pixels
    }

    fn sample_colors(pixels: &[u8]) -> [[u8; 4]; 4] {
        [(16, 32), (48, 32), (32, 54), (32, 8)].map(|(x, y)| {
            let offset = (y * 64 + x) * 4;
            pixels[offset..offset + 4].try_into().unwrap()
        })
    }
}
