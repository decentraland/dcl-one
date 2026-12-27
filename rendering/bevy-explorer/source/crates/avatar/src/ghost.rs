//! The ghost avatar: a hologram of the base body in the player's name colour, following the player's
//! animation, shown from the moment a player appears until their avatar has loaded, so nobody stands
//! invisible while their files are fetched. It appears bottom-up; once the avatar is built, the
//! two swap bottom-up: the avatar's meshes are clipped to a reveal height rising from the feet
//! (`reveal_mesh_tag`) while the ghost is clipped to the same height from the other side
//! (ghost_avatar.wgsl). A player gets one ghost, on their first appearance; a later change of look
//! rebuilds the avatar without one. Scene avatars and photo booths never get one.

use std::f32::consts::PI;

use bevy::{
    app::PropagateStop,
    gltf::{Gltf, GltfAssetLabel},
    pbr::NotShadowCaster,
    prelude::*,
    render::{
        mesh::{skinning::SkinnedMesh, MeshTag},
        render_resource::{AsBindGroup, ShaderRef},
        view::DynamicSkinnedMeshBounds,
    },
    scene::{InstanceId, SceneSpawner},
};
use common::{
    sets::SceneSets,
    structs::{AppConfig, PrimaryUser},
};
use comms::{global_crdt::ForeignPlayer, profile::UserProfile};
use scene_material::{
    highlight::Highlight, reveal_mesh_tag, unrevealed_mesh_tag, SceneMaterial,
    SCENE_MATERIAL_REVEAL_FULL_HEIGHT as REVEAL_HEIGHT,
    SCENE_MATERIAL_REVEAL_HIDE_HEIGHT as HIDE_HEIGHT,
};

use crate::{mask_material::MaskMaterial, process_avatar, AvatarProcessed, AvatarSelection};

/// the ghost's bottom-up appearance
const REVEAL_DURATION: f32 = 0.8;
/// the bottom-up handover from the ghost to the avatar
const HANDOVER_DURATION: f32 = 0.5;

/// the content server's BaseMale body (`urn:decentraland:off-chain:base-avatars:BaseMale`),
/// without its textures and face masks, skinned to the "Avatar_*" armature the embedded
/// animations drive
const GHOST_BODY_PATH: &str = "embedded://avatars/ghost_body.glb";
/// the file's only animation is Idle_Male
const IDLE_PATH: &str = "embedded://animations/idle.glb";

pub struct GhostAvatarPlugin;

impl Plugin for GhostAvatarPlugin {
    fn build(&self, app: &mut App) {
        app.add_plugins(MaterialPlugin::<GhostMaterial>::default());
        app.add_systems(Startup, load_ghost_body);
        app.add_systems(
            Update,
            (
                spawn_ghosts,
                dress_ghosts
                    .after(process_avatar)
                    .before(crate::animate::animate),
                clip_built_avatars,
                animate_ghosts,
            )
                .chain()
                .in_set(SceneSets::PostLoop),
        );
    }
}

#[derive(Asset, TypePath, AsBindGroup, Clone)]
pub struct GhostMaterial {
    /// the player's name colour
    #[uniform(0)]
    color: LinearRgba,
    /// x: the reveal height above the feet; y: 1 shows the ghost below it, -1 above it; z: 1
    /// fades the ghost near the camera like an avatar
    #[uniform(0)]
    reveal: Vec4,
}

impl Material for GhostMaterial {
    fn vertex_shader() -> ShaderRef {
        "embedded://shaders/ghost_avatar.wgsl".into()
    }

    fn fragment_shader() -> ShaderRef {
        "embedded://shaders/ghost_avatar.wgsl".into()
    }

    fn alpha_mode(&self) -> AlphaMode {
        AlphaMode::Blend
    }
}

/// The ghost body and its initial pose before the first movement clip is ready.
#[derive(Resource)]
struct GhostBody {
    gltf: Handle<Gltf>,
    idle: Handle<AnimationClip>,
}

fn load_ghost_body(mut commands: Commands, asset_server: Res<AssetServer>) {
    commands.insert_resource(GhostBody {
        gltf: asset_server.load(GHOST_BODY_PATH),
        idle: asset_server.load(GltfAssetLabel::Animation(0).from_asset(IDLE_PATH)),
    });
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum GhostPhase {
    /// the ghost appears bottom-up
    Revealing,
    /// the ghost stands in for the avatar until it is built
    Visible,
    /// the ghost gives way to the avatar bottom-up
    HandingOver,
    /// done: the avatar shows
    Hidden,
}

/// the ghost's animation, apart from the ECS so a test can drive it
#[derive(Debug)]
struct GhostAnimation {
    phase: GhostPhase,
    elapsed: f32,
    /// the avatar is built and clipped away, waiting for the handover
    avatar_ready: bool,
    /// the reveal height both the ghost and the avatar are clipped to
    height: f32,
}

/// one tick's outcome
struct GhostStep {
    /// the ghost's reveal plane changed: its height, and whether the ghost shows below it
    ghost: Option<(f32, bool)>,
    /// the handover finished: the ghost goes, the avatar is unclipped
    finished: bool,
}

impl GhostAnimation {
    fn new() -> Self {
        Self {
            phase: GhostPhase::Revealing,
            elapsed: 0.0,
            avatar_ready: false,
            height: HIDE_HEIGHT,
        }
    }

    /// whether the ghost stands in: an avatar built now is clipped away until the handover
    fn standing_in(&self) -> bool {
        matches!(self.phase, GhostPhase::Revealing | GhostPhase::Visible)
    }

    /// the reveal height the avatar's meshes are clipped to; None once (or while never) unclipped
    fn avatar_reveal(&self) -> Option<f32> {
        match self.phase {
            GhostPhase::Revealing | GhostPhase::Visible => self.avatar_ready.then_some(HIDE_HEIGHT),
            GhostPhase::HandingOver => Some(self.height),
            GhostPhase::Hidden => None,
        }
    }

    /// the reveal height an avatar built now is clipped to: hidden while the ghost stands in,
    /// the current plane mid-handover so a look rebuilt then doesn't pop in above it; None once
    /// the ghost is gone
    fn built_avatar_reveal(&self) -> Option<f32> {
        self.avatar_reveal()
            .or_else(|| self.standing_in().then_some(HIDE_HEIGHT))
    }

    fn tick(&mut self, dt: f32) -> GhostStep {
        match self.phase {
            GhostPhase::Revealing => {
                self.elapsed += dt;
                let progress = (self.elapsed / REVEAL_DURATION).min(1.0);
                self.height = HIDE_HEIGHT + (REVEAL_HEIGHT - HIDE_HEIGHT) * progress;
                if progress >= 1.0 {
                    self.phase = GhostPhase::Visible;
                    self.elapsed = 0.0;
                }
                GhostStep {
                    ghost: Some((self.height, true)),
                    finished: false,
                }
            }
            GhostPhase::Visible => {
                if !self.avatar_ready {
                    return GhostStep {
                        ghost: None,
                        finished: false,
                    };
                }
                self.phase = GhostPhase::HandingOver;
                self.elapsed = 0.0;
                self.height = HIDE_HEIGHT;
                GhostStep {
                    ghost: Some((self.height, false)),
                    finished: false,
                }
            }
            GhostPhase::HandingOver => {
                self.elapsed += dt;
                let progress = (self.elapsed / HANDOVER_DURATION).min(1.0);
                self.height = HIDE_HEIGHT + (REVEAL_HEIGHT - HIDE_HEIGHT) * progress;
                if progress >= 1.0 {
                    self.phase = GhostPhase::Hidden;
                    return GhostStep {
                        ghost: None,
                        finished: true,
                    };
                }
                GhostStep {
                    ghost: Some((self.height, false)),
                    finished: false,
                }
            }
            GhostPhase::Hidden => GhostStep {
                ghost: None,
                finished: false,
            },
        }
    }
}

/// a player's ghost, kept once it is gone so they never get another
#[derive(Component)]
pub struct AvatarGhost {
    animation: GhostAnimation,
    /// the body entity under the player; the base body's scene spawns under it
    body: Entity,
    material: Handle<GhostMaterial>,
}

impl AvatarGhost {
    /// whether the ghost is on show: the nametag sits at a fixed height above it
    pub fn showing(&self) -> bool {
        self.animation.phase != GhostPhase::Hidden
    }
}

/// a ghost's body until it is dressed: the base body's scene spawns under it once the glTF is
/// in, then every mesh gets the ghost material and the armature follows the player
#[derive(Component)]
struct GhostDressing {
    material: Handle<GhostMaterial>,
    /// the body's scene, once spawned
    scene: Option<InstanceId>,
}

/// an avatar mesh clipped to the reveal of this player's ghost
#[derive(Component)]
struct RevealedBy(Entity);

fn spawn_ghosts(
    mut commands: Commands,
    players: Query<
        (Entity, &UserProfile, Has<PrimaryUser>),
        (
            Added<AvatarSelection>,
            Without<AvatarGhost>,
            Or<(With<ForeignPlayer>, With<PrimaryUser>)>,
        ),
    >,
    mut materials: ResMut<Assets<GhostMaterial>>,
    config: Res<AppConfig>,
) {
    if !config.graphics.avatar_ghosts {
        return;
    }

    for (player, profile, is_primary) in &players {
        let material = materials.add(GhostMaterial {
            color: profile.name_color().to_linear(),
            // the primary avatar doesn't dither either (`AvatarSelection::disable_dither`)
            reveal: Vec4::new(HIDE_HEIGHT, 1.0, if is_primary { 0.0 } else { 1.0 }, 0.0),
        });
        let body = commands
            .spawn((
                // the avatars' frame
                Transform::from_rotation(Quat::from_rotation_y(PI)),
                // until dressed
                Visibility::Hidden,
                GhostDressing {
                    material: material.clone(),
                    scene: None,
                },
                // the hover glow is the avatar's
                PropagateStop::<Highlight>::default(),
                ChildOf(player),
            ))
            .id();
        commands.entity(player).try_insert(AvatarGhost {
            animation: GhostAnimation::new(),
            body,
            material,
        });
    }
}

/// spawns the base body under each new ghost, then dresses it: the ghost material on every
/// mesh and the player's animation targets on the armature
fn dress_ghosts(
    mut commands: Commands,
    body: Res<GhostBody>,
    asset_server: Res<AssetServer>,
    gltfs: Res<Assets<Gltf>>,
    mut scene_spawner: ResMut<SceneSpawner>,
    mut bodies: Query<(Entity, &ChildOf, &mut GhostDressing)>,
    animators: Query<(), crate::AvatarAnimatorFilter>,
    nodes: Query<(&Name, &ChildOf)>,
    transforms: Query<&Transform>,
    mesh_nodes: Query<(&Mesh3d, Has<SkinnedMesh>)>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut graphs: ResMut<Assets<AnimationGraph>>,
) {
    for (root, parent, mut dressing) in &mut bodies {
        let Some(scene) = dressing.scene else {
            if asset_server.load_state(&body.gltf).is_failed() {
                warn!("the ghost body didn't load: ghosts stay invisible");
                commands.entity(root).try_remove::<GhostDressing>();
                continue;
            }
            let Some(gltf) = gltfs.get(&body.gltf) else {
                continue;
            };
            match gltf.default_scene.as_ref() {
                Some(h_scene) => {
                    dressing.scene = Some(scene_spawner.spawn_as_child(h_scene.clone(), root));
                }
                None => {
                    warn!("the ghost body has no scene: ghosts stay invisible");
                    commands.entity(root).try_remove::<GhostDressing>();
                }
            }
            continue;
        };
        let owner = parent.parent();
        let needs_animator = !animators.contains(owner);
        if !scene_spawner.instance_is_ready(scene)
            || (needs_animator && !asset_server.is_loaded_with_dependencies(&body.idle))
        {
            continue;
        }

        let mut armature = None;
        let mut bones = Vec::new();
        for entity in scene_spawner.iter_instance_entities(scene) {
            let Ok((name, _)) = nodes.get(entity) else {
                continue;
            };
            let name = name.to_lowercase();
            let mesh_node = mesh_nodes.get(entity).ok();
            if name == "armature" {
                armature = Some(entity);
            } else if crate::is_avatar_bone(&name, mesh_node.map(|(mesh, _)| mesh)) {
                bones.push((entity, name));
            }
            if let Some((mesh, skinned)) = mesh_node {
                commands
                    .entity(entity)
                    .try_remove::<MeshMaterial3d<StandardMaterial>>()
                    .try_insert((MeshMaterial3d(dressing.material.clone()), NotShadowCaster));
                if skinned && crate::generate_joint_bounds(&mut meshes, mesh.id()) {
                    commands.entity(entity).try_insert(DynamicSkinnedMeshBounds);
                }
            }
        }

        if let Some(armature) = armature {
            let new_graph = needs_animator.then(|| {
                crate::start_avatar_animator(
                    &mut commands,
                    &mut graphs,
                    owner,
                    Some(body.idle.clone()),
                    false,
                )
            });
            crate::bind_avatar_bones(
                &mut commands,
                &nodes,
                owner,
                armature,
                transforms.get(armature).ok(),
                collectibles::BASE_MALE_BODY_SHAPE,
                bones.iter().map(|(bone, name)| (name.as_str(), *bone)),
                new_graph.as_ref().and_then(|graph| graphs.get_mut(graph)),
            );
        } else {
            warn!("the ghost body has no armature: ghosts stand still");
        }

        commands
            .entity(root)
            .try_insert(Visibility::Inherited)
            .try_remove::<GhostDressing>();
    }
}

// an avatar built while its ghost stands in is clipped away, to be revealed by the handover; one
// rebuilt mid-handover (a look change) joins the reveal at its current height
fn clip_built_avatars(
    mut commands: Commands,
    built: Query<(Entity, &ChildOf), Added<AvatarProcessed>>,
    mut ghosts: Query<&mut AvatarGhost>,
    children: Query<&Children>,
    mut meshes: Query<
        (&mut Mesh3d, &mut MeshTag),
        Or<(
            With<MeshMaterial3d<SceneMaterial>>,
            With<MeshMaterial3d<MaskMaterial>>,
        )>,
    >,
) {
    for (avatar, parent) in &built {
        let player = parent.parent();
        let Ok(mut ghost) = ghosts.get_mut(player) else {
            continue;
        };
        let Some(height) = ghost.animation.built_avatar_reveal() else {
            continue;
        };

        let mut clipped = false;
        for entity in children.iter_descendants(avatar) {
            let Ok((mut mesh, mut tag)) = meshes.get_mut(entity) else {
                continue;
            };
            tag.0 = reveal_mesh_tag(tag.0, height);
            // bevy's mesh extraction doesn't watch MeshTag (0.16); Mesh3d is on its list
            mesh.set_changed();
            commands.entity(entity).try_insert(RevealedBy(player));
            clipped = true;
        }
        // an avatar with nothing to show keeps its ghost
        if clipped {
            ghost.animation.avatar_ready = true;
        }
    }
}

fn animate_ghosts(
    mut commands: Commands,
    time: Res<Time>,
    mut ghosts: Query<&mut AvatarGhost>,
    mut materials: ResMut<Assets<GhostMaterial>>,
    mut revealed: Query<(Entity, &mut Mesh3d, &mut MeshTag, &RevealedBy)>,
) {
    let dt = time.delta_secs();
    for mut ghost in &mut ghosts {
        let step = ghost.animation.tick(dt);
        if let Some((height, below)) = step.ghost {
            if let Some(material) = materials.get_mut(&ghost.material) {
                material.reveal.x = height;
                material.reveal.y = if below { 1.0 } else { -1.0 };
            }
        }
        if step.finished {
            commands.entity(ghost.body).try_despawn();
        }
    }

    for (entity, mut mesh, mut tag, revealed_by) in &mut revealed {
        let reveal = ghosts
            .get(revealed_by.0)
            .ok()
            .and_then(|ghost| ghost.animation.avatar_reveal());
        let changed = match reveal {
            Some(height) => {
                let revealed = reveal_mesh_tag(tag.0, height);
                tag.set_if_neq(MeshTag(revealed))
            }
            None => {
                tag.0 = unrevealed_mesh_tag(tag.0);
                commands.entity(entity).try_remove::<RevealedBy>();
                true
            }
        };
        // bevy's mesh extraction doesn't watch MeshTag (0.16); Mesh3d is on its list
        if changed {
            mesh.set_changed();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use crate::{
        animate::{URN_IDLE, URN_RUN, URN_WALK},
        tests::{body_plays, register_test_emote_gltf, render_definition},
    };
    use bevy::{animation::AnimationTargetId, asset::LoadState};
    use common::structs::AvatarDynamicState;

    use super::*;

    const FRAME: f32 = 0.05;

    /// ticks the animation through `seconds` of frames
    fn run(animation: &mut GhostAnimation, seconds: f32) -> Vec<GhostStep> {
        let frames = (seconds / FRAME).round() as usize;
        (0..frames).map(|_| animation.tick(FRAME)).collect()
    }

    #[test]
    fn reveals_bottom_up_then_stands_in() {
        let mut animation = GhostAnimation::new();
        assert!(animation.standing_in());

        let steps = run(&mut animation, REVEAL_DURATION / 2.0);
        assert_eq!(animation.phase, GhostPhase::Revealing);
        let (height, below) = steps.last().unwrap().ghost.unwrap();
        assert!(below);
        assert!(height > HIDE_HEIGHT && height < REVEAL_HEIGHT);

        // a frame past the duration: the reveal is complete
        run(&mut animation, REVEAL_DURATION / 2.0 + FRAME);
        assert_eq!(animation.phase, GhostPhase::Visible);
        assert!((animation.height - REVEAL_HEIGHT).abs() < 1e-4);

        // nothing to hand over to: the ghost stays, and nothing is clipped
        let steps = run(&mut animation, 10.0);
        assert_eq!(animation.phase, GhostPhase::Visible);
        assert!(steps
            .iter()
            .all(|step| step.ghost.is_none() && !step.finished));
        assert_eq!(animation.avatar_reveal(), None);
    }

    #[test]
    fn avatar_built_during_the_reveal_waits_clipped_for_the_handover() {
        let mut animation = GhostAnimation::new();
        run(&mut animation, 0.2);
        animation.avatar_ready = true;
        assert_eq!(animation.avatar_reveal(), Some(HIDE_HEIGHT));

        // the reveal completes, then the handover starts at once from the feet, the ghost now
        // showing above the plane
        let steps = run(&mut animation, REVEAL_DURATION - 0.2 + FRAME);
        assert_eq!(animation.phase, GhostPhase::HandingOver);
        let handover_start = steps
            .iter()
            .find(|step| step.ghost.is_some_and(|(_, below)| !below))
            .unwrap();
        assert_eq!(handover_start.ghost, Some((HIDE_HEIGHT, false)));
        assert_eq!(animation.avatar_reveal(), Some(animation.height));
    }

    #[test]
    fn hands_over_bottom_up_then_finishes_once() {
        let mut animation = GhostAnimation::new();
        run(&mut animation, REVEAL_DURATION + FRAME);
        animation.avatar_ready = true;
        animation.tick(0.0);

        let steps = run(&mut animation, HANDOVER_DURATION / 2.0);
        let (ghost_height, below) = steps.last().unwrap().ghost.unwrap();
        assert!(!below);
        assert_eq!(animation.avatar_reveal(), Some(ghost_height));
        assert!(ghost_height > HIDE_HEIGHT && ghost_height < REVEAL_HEIGHT);

        let steps = run(&mut animation, HANDOVER_DURATION / 2.0 + FRAME);
        assert_eq!(animation.phase, GhostPhase::Hidden);
        assert_eq!(steps.iter().filter(|step| step.finished).count(), 1);
        assert_eq!(animation.avatar_reveal(), None);
        assert!(!animation.standing_in());

        let steps = run(&mut animation, 1.0);
        assert!(steps
            .iter()
            .all(|step| step.ghost.is_none() && !step.finished));
    }

    #[test]
    fn avatar_rebuilt_mid_handover_joins_the_reveal() {
        let mut animation = GhostAnimation::new();
        // while the ghost stands in, a built avatar is clipped away
        assert_eq!(animation.built_avatar_reveal(), Some(HIDE_HEIGHT));
        run(&mut animation, REVEAL_DURATION + FRAME);
        assert_eq!(animation.built_avatar_reveal(), Some(HIDE_HEIGHT));
        animation.avatar_ready = true;
        animation.tick(0.0);

        // mid-handover, a rebuilt avatar is clipped to the plane as it stands
        run(&mut animation, HANDOVER_DURATION / 2.0);
        let height = animation.built_avatar_reveal().unwrap();
        assert!(height > HIDE_HEIGHT && height < REVEAL_HEIGHT);
        assert_eq!(animation.avatar_reveal(), Some(height));

        // once the ghost is gone, nothing is clipped
        run(&mut animation, HANDOVER_DURATION / 2.0 + FRAME);
        assert_eq!(animation.built_avatar_reveal(), None);
    }

    /// runs the app until the ghost body and the idle clip are loaded
    fn load_ghost_body_in(app: &mut App) {
        let started = Instant::now();
        loop {
            app.update();
            let server = app.world().resource::<AssetServer>();
            let body = app.world().resource::<GhostBody>();
            let states = [server.load_state(&body.gltf), server.load_state(&body.idle)];
            if states.iter().all(LoadState::is_loaded) {
                return;
            }
            if let Some(failed) = states.iter().find(|state| state.is_failed()) {
                panic!("{failed:?}");
            }
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "loading timed out"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// The embedded body loads without a renderer, carries no textures or face masks, and its
    /// armature has every bone the idle clip animates.
    #[test]
    fn ghost_body_has_the_idle_bones() {
        use bevy::{
            asset::AssetPlugin,
            gltf::{GltfNode, GltfPlugin},
            platform::collections::HashSet,
            render::mesh::skinning::SkinnedMeshInverseBindposes,
            scene::ScenePlugin,
        };

        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            assets::EmbedAssetsPlugin,
            ScenePlugin,
            GltfPlugin::default(),
        ))
        .init_asset::<Mesh>()
        .init_asset::<Image>()
        .init_asset::<StandardMaterial>()
        .init_asset::<SkinnedMeshInverseBindposes>()
        .init_asset::<AnimationClip>()
        .add_systems(Startup, load_ghost_body);
        app.finish();
        app.cleanup();
        load_ghost_body_in(&mut app);

        let world = app.world();
        let body = world.resource::<GhostBody>();
        let gltf = world.resource::<Assets<Gltf>>().get(&body.gltf).unwrap();
        assert!(gltf.default_scene.is_some());
        assert!(gltf.materials.is_empty(), "the ghost material dresses it");

        let nodes = world.resource::<Assets<GltfNode>>();
        let armature = nodes.get(&gltf.named_nodes["Armature"]).unwrap();
        let mut meshes = 0;
        let mut ids = HashSet::new();
        let mut pending = vec![(armature, vec![Name::new("Armature")])];
        while let Some((node, path)) = pending.pop() {
            assert!(!node.name.to_lowercase().contains("mask"), "{}", node.name);
            meshes += node.mesh.is_some() as usize;
            ids.insert(AnimationTargetId::from_names(path.iter()));
            for child in &node.children {
                let child = nodes.get(child).unwrap();
                let mut path = path.clone();
                path.push(Name::new(child.name.clone()));
                pending.push((child, path));
            }
        }
        // feet, hands, head, lower and upper body
        assert_eq!(meshes, 5);

        let idle = world
            .resource::<Assets<AnimationClip>>()
            .get(&body.idle)
            .unwrap();
        assert!(
            idle.curves().len() > 50,
            "{} animated bones",
            idle.curves().len()
        );
        let missing = idle.curves().keys().filter(|id| !ids.contains(*id)).count();
        assert_eq!(
            missing, 0,
            "{missing} animated bones are not in the ghost body"
        );
    }

    fn loading_player() -> (App, Entity) {
        use bevy::{
            animation::AnimationPlugin,
            gltf::GltfPlugin,
            render::view::{visibility::VisibilityClass, VisibilityPlugin},
            time::TimeUpdateStrategy,
        };
        use common::structs::{EmoteLifecycleEvent, SceneDrivenAnimationFeedback};

        let mut app = crate::tests::app_with_avatar_scenes_and(|app| {
            app.add_plugins((
                assets::EmbedAssetsPlugin,
                VisibilityPlugin,
                GltfPlugin::default(),
                AnimationPlugin,
            ))
            .init_asset::<Image>()
            .init_asset::<Shader>()
            .add_plugins(GhostAvatarPlugin)
            .init_asset::<bevy_kira_audio::AudioSource>()
            .init_resource::<SceneDrivenAnimationFeedback>()
            .add_event::<EmoteLifecycleEvent>()
            .insert_resource(TimeUpdateStrategy::ManualDuration(Duration::from_secs_f32(
                FRAME,
            )))
            .register_type::<Mesh3d>()
            .register_type::<MeshMaterial3d<StandardMaterial>>()
            .register_type::<SkinnedMesh>()
            .register_type::<bevy::render::primitives::Aabb>()
            .register_type::<VisibilityClass>()
            .add_systems(Update, (crate::spawn_scenes, process_avatar).chain())
            .add_systems(
                Update,
                (crate::animate::animate, crate::animate::play_systems())
                    .chain()
                    .after(process_avatar)
                    .in_set(SceneSets::PostLoop),
            )
            .add_systems(
                PostUpdate,
                crate::restore_armature_rest.before(bevy::app::Animation),
            );
        });
        // Asset loading uses wall time. Finish it before advancing the reveal's fixed clock.
        let server = app.world().resource::<AssetServer>().clone();
        let clips = [
            (&*URN_IDLE, "embedded://animations/idle.glb"),
            (&*URN_WALK, "embedded://animations/walk.glb"),
            (&*URN_RUN, "embedded://animations/run.glb"),
        ]
        .map(|(urn, path)| (urn, server.load::<Gltf>(path)));
        load_ghost_body_in(&mut app);
        let started = Instant::now();
        for (urn, gltf) in clips {
            while !server.is_loaded_with_dependencies(&gltf) {
                assert!(started.elapsed() < Duration::from_secs(60), "loading {urn}");
                app.update();
                std::thread::sleep(Duration::from_millis(5));
            }
            register_test_emote_gltf(app.world_mut(), urn.as_str(), gltf);
        }
        let owner = app
            .world_mut()
            .spawn((
                Transform::default(),
                Visibility::Inherited,
                PrimaryUser::default(),
                UserProfile::default(),
                AvatarDynamicState::default(),
                AvatarSelection {
                    scene: None,
                    shape: crate::AvatarShape(default()),
                    automatic_delete: false,
                    disable_dither: true,
                },
            ))
            .id();
        (app, owner)
    }

    fn dressed_ghost() -> (App, Entity) {
        let (mut app, owner) = loading_player();
        let started = Instant::now();
        while app.world().get::<AnimationPlayer>(owner).is_none() {
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "the ghost never dressed"
            );
            app.update();
        }
        (app, owner)
    }

    fn add_outfit(world: &mut World, owner: Entity) -> Entity {
        let mut render = render_definition(false, true);
        render.body_shape = collectibles::BASE_MALE_BODY_SHAPE.to_owned();
        // The walk file carries a different skinned reference body from the ghost.
        render.body.model.as_mut().unwrap().gltf = world
            .resource::<AssetServer>()
            .load("embedded://animations/walk.glb");
        world
            .spawn((
                crate::AvatarDefinition {
                    render,
                    emote: None,
                },
                ChildOf(owner),
                Transform::default(),
                Visibility::Hidden,
            ))
            .id()
    }

    #[test]
    fn a_ghost_slows_to_idle_while_a_triggered_emote_waits_for_the_outfit() {
        use common::structs::{EmoteCommand, EmoteMask};

        let (mut app, owner) = dressed_ghost();
        let world = app.world_mut();
        let wave = collectibles::EmoteUrn::new("wave").unwrap();
        let gltf = world
            .resource::<AssetServer>()
            .load("embedded://animations/run.glb");
        register_test_emote_gltf(world, wave.as_str(), gltf);
        world.get_mut::<AvatarDynamicState>(owner).unwrap().velocity = Vec3::NEG_Z * 1.5;
        let started = Instant::now();
        while !body_plays(app.world(), owner, &URN_WALK) {
            assert!(started.elapsed() < Duration::from_secs(60));
            app.update();
        }
        let world = app.world_mut();
        world.get_mut::<AvatarDynamicState>(owner).unwrap().velocity = Vec3::ZERO;
        world.entity_mut(owner).insert(EmoteCommand {
            urn: wave.as_str().to_owned(),
            timestamp: 1,
            r#loop: true,
            mask: EmoteMask::FullBody,
        });
        for _ in 0..20 {
            app.update();
            assert!(!body_plays(app.world(), owner, &wave));
        }
        assert!(body_plays(app.world(), owner, &URN_IDLE));
        add_outfit(app.world_mut(), owner);
        while !body_plays(app.world(), owner, &wave) {
            assert!(started.elapsed() < Duration::from_secs(60));
            app.update();
        }
    }

    #[test]
    fn a_ghost_finishes_landing_while_a_triggered_emote_waits_for_the_outfit() {
        use crate::{animate::URN_JUMP, tests::gltf_with_scene};
        use common::structs::{Clips, EmoteCommand, EmoteMask};

        let (mut app, owner) = dressed_ghost();
        let world = app.world_mut();
        let mut clip = AnimationClip::default();
        clip.set_duration(1.0);
        let clip = world.resource_mut::<Assets<AnimationClip>>().add(clip);
        let mut gltf = gltf_with_scene(None);
        gltf.named_animations.insert("_Avatar".into(), clip);
        let gltf = world.resource_mut::<Assets<Gltf>>().add(gltf);
        let wave = collectibles::EmoteUrn::new("wave").unwrap();
        register_test_emote_gltf(world, URN_JUMP.as_str(), gltf.clone());
        register_test_emote_gltf(world, wave.as_str(), gltf);
        world.entity_mut(owner).insert(EmoteCommand {
            urn: wave.as_str().to_owned(),
            timestamp: 1,
            r#loop: true,
            mask: EmoteMask::FullBody,
        });
        world
            .get_mut::<AvatarDynamicState>(owner)
            .unwrap()
            .ground_height = 1.0;
        app.update();
        assert!(body_plays(app.world(), owner, &URN_JUMP));

        app.world_mut()
            .get_mut::<AvatarDynamicState>(owner)
            .unwrap()
            .ground_height = 0.0;
        app.update();
        let world = app.world();
        assert!(body_plays(world, owner, &URN_JUMP));
        let jump = world.get::<Clips>(owner).unwrap().named[URN_JUMP.as_str()].0;
        let player = world.get::<AnimationPlayer>(owner).unwrap();
        assert_eq!(player.animation(jump).unwrap().speed(), 1.5);

        for _ in 0..24 {
            app.update();
        }
        assert!(body_plays(app.world(), owner, &URN_IDLE));
        add_outfit(app.world_mut(), owner);
        let started = Instant::now();
        while !body_plays(app.world(), owner, &wave) {
            assert!(started.elapsed() < Duration::from_secs(60));
            app.update();
        }
    }

    /// The stand-in of a waiting emote falls and touches down as the remote player itself does: in
    /// the engine's own clip while the long fall's has not loaded.
    #[test]
    fn a_ghost_touches_down_from_a_long_fall_while_a_triggered_emote_waits_for_the_outfit() {
        use crate::{
            animate::{held_scene_clip, remote_stance::MovementSceneClips, URN_JUMP},
            foreign_dynamics::{RemoteGait, RemoteStance},
            remote_timeline::legacy_animation::Stance,
            tests::gltf_with_scene,
        };
        use common::structs::{Clips, EmoteCommand, EmoteMask};

        for loaded in [true, false] {
            let (mut app, owner) = dressed_ghost();
            let world = app.world_mut();
            let mut clip = AnimationClip::default();
            clip.set_duration(1.0);
            let clip = world.resource_mut::<Assets<AnimationClip>>().add(clip);
            let mut gltf = gltf_with_scene(None);
            gltf.named_animations.insert("_Avatar".into(), clip);
            let gltf = world.resource_mut::<Assets<Gltf>>().add(gltf);
            let long_fall = comms::global_crdt::scene_anim_urn("bafyown", "bafylongfall");
            let long_fall = collectibles::EmoteUrn::new(&long_fall).unwrap();
            register_test_emote_gltf(world, URN_JUMP.as_str(), gltf.clone());
            if loaded {
                register_test_emote_gltf(world, long_fall.as_str(), gltf);
            }
            world.spawn(
                MovementSceneClips::resolve("bafyown", |path| {
                    let long_fall = path.contains("Long_Fall");
                    Some(
                        if long_fall {
                            "bafylongfall"
                        } else {
                            "bafyother"
                        }
                        .to_owned(),
                    )
                })
                .unwrap(),
            );
            world.entity_mut(owner).insert((
                EmoteCommand {
                    urn: "wave".to_owned(),
                    timestamp: 1,
                    r#loop: true,
                    mask: EmoteMask::FullBody,
                },
                RemoteGait::default(),
                RemoteStance(Some(Stance::LongFall)),
            ));
            world
                .get_mut::<AvatarDynamicState>(owner)
                .unwrap()
                .ground_height = 1.0;
            for _ in 0..3 {
                app.update();
            }
            let falling = if loaded { &long_fall } else { &*URN_JUMP };
            assert!(body_plays(app.world(), owner, falling), "{loaded}");
            if !loaded {
                let load = held_scene_clip(app.world(), owner).expect("the long fall's load");
                app.update();
                assert!(load.upgrade().is_some(), "the load started again");
            }

            let world = app.world_mut();
            world.get_mut::<RemoteStance>(owner).unwrap().0 = None;
            world
                .get_mut::<AvatarDynamicState>(owner)
                .unwrap()
                .ground_height = 0.0;
            app.update();
            let world = app.world();
            assert!(body_plays(world, owner, &URN_JUMP), "{loaded}");
            let jump = world.get::<Clips>(owner).unwrap().named[URN_JUMP.as_str()].0;
            let player = world.get::<AnimationPlayer>(owner).unwrap();
            assert_eq!(player.animation(jump).unwrap().speed(), 1.5, "{loaded}");
        }
    }

    fn bone(world: &mut World, root: Entity, name: &str) -> Entity {
        world
            .query::<&Children>()
            .query(world)
            .iter_descendants(root)
            .find(|&e| world.get::<Name>(e).is_some_and(|n| n.as_str() == name))
            .unwrap()
    }

    #[test]
    fn a_late_ghost_joins_a_walk_in_progress() {
        let (mut app, owner) = loading_player();
        let world = app.world_mut();
        // Keep the ghost body from spawning until the outfit is walking. Its idle clip is still
        // unavailable when the body arrives and joins the outfit's animator.
        let mut body = world.resource_mut::<GhostBody>();
        let gltf = std::mem::take(&mut body.gltf);
        let _idle = std::mem::take(&mut body.idle);
        let build = add_outfit(world, owner);
        world.get_mut::<AvatarDynamicState>(owner).unwrap().velocity = Vec3::NEG_Z * 1.5;
        let started = Instant::now();
        while !body_plays(app.world(), owner, &URN_WALK) {
            assert!(started.elapsed() < Duration::from_secs(60));
            app.update();
        }
        let world = app.world_mut();
        assert!(world.get::<AvatarProcessed>(build).is_some());
        let ghost = world.get::<AvatarGhost>(owner).unwrap().body;
        assert!(world.get::<GhostDressing>(ghost).is_some());
        world.resource_mut::<GhostBody>().gltf = gltf;
        for _ in 0..4 {
            app.update();
        }
        assert!(app.world().get::<GhostDressing>(ghost).is_none());
        let ghost_leg = bone(app.world_mut(), ghost, "Avatar_LeftLeg");
        let outfit_leg = bone(app.world_mut(), build, "Avatar_LeftLeg");
        let legs = |app: &App| {
            let rotation = |e| app.world().get::<Transform>(e).unwrap().rotation;
            let a = rotation(ghost_leg);
            let b = rotation(outfit_leg);
            assert!(a.abs_diff_eq(b, 0.00001), "ghost {a:?}, outfit {b:?}");
            a
        };
        let before = legs(&app);
        for _ in 0..4 {
            app.update();
        }
        assert!(before.angle_between(legs(&app)) > 0.01);
    }

    #[test]
    fn ghost_and_outfit_restore_their_armatures_when_walk_replaces_an_emote() {
        use bevy::{
            animation::{animated_field, animation_curves::AnimatableCurve},
            gltf::GltfNode,
            math::curve::{ConstantCurve, Interval},
        };
        use common::structs::{SceneDrivenAnim, SceneDrivenAnimationRequest};

        let (mut app, owner) = dressed_ghost();
        let world = app.world_mut();
        let ghost = world.get::<AvatarGhost>(owner).unwrap().body;
        let ghost_armature = bone(world, ghost, "Armature");
        let rest_transform = |world: &World, gltf: &Gltf| {
            world
                .resource::<Assets<GltfNode>>()
                .get(&gltf.named_nodes["Armature"])
                .unwrap()
                .transform
        };
        let ghost_rest = rest_transform(
            world,
            world
                .resource::<Assets<Gltf>>()
                .get(&world.resource::<GhostBody>().gltf)
                .unwrap(),
        );
        let tilt = ghost_rest.rotation * Quat::from_rotation_x(30_f32.to_radians());
        let armature_target = AnimationTargetId::from_name(&Name::new("Armature"));
        let mut clip = AnimationClip::default();
        clip.add_curve_to_target(
            armature_target,
            AnimatableCurve::new(
                animated_field!(Transform::rotation),
                ConstantCurve::new(Interval::UNIT, tilt),
            ),
        );
        let clip = world.resource_mut::<Assets<AnimationClip>>().add(clip);
        let mut gltf = crate::tests::gltf_with_scene(None);
        gltf.named_animations.insert("_Avatar".into(), clip);
        let gltf = world.resource_mut::<Assets<Gltf>>().add(gltf);
        let emote = collectibles::EmoteUrn::new("tilt").unwrap();
        register_test_emote_gltf(world, emote.as_str(), gltf);

        let play = |app: &mut App, urn: &collectibles::EmoteUrn| {
            app.world_mut().entity_mut(owner).insert(SceneDrivenAnim {
                active: Some(SceneDrivenAnimationRequest {
                    urn: urn.as_str().to_owned(),
                    r#loop: true,
                    speed: 1.0,
                    transition_seconds: 0.1,
                    ..default()
                }),
            });
            let started = Instant::now();
            while !body_plays(app.world(), owner, urn) {
                assert!(started.elapsed() < Duration::from_secs(60), "{urn}");
                app.update();
            }
        };
        let transform = |app: &App, entity| *app.world().get::<Transform>(entity).unwrap();
        let finish_transition = |app: &mut App| {
            for _ in 0..4 {
                app.update();
            }
        };

        play(&mut app, &emote);
        assert!(transform(&app, ghost_armature)
            .rotation
            .abs_diff_eq(tilt, 1e-5));
        play(&mut app, &URN_WALK);
        finish_transition(&mut app);
        assert_eq!(transform(&app, ghost_armature), ghost_rest);

        let world = app.world_mut();
        let build = add_outfit(world, owner);
        let outfit = world.get::<crate::AvatarDefinition>(build).unwrap();
        let walk = world
            .resource::<Assets<Gltf>>()
            .get(&outfit.render.body.model.as_ref().unwrap().gltf)
            .unwrap();
        let outfit_rest = rest_transform(world, walk);
        let walk_clip = world
            .resource::<Assets<AnimationClip>>()
            .get(&walk.named_animations["Walk"])
            .unwrap();
        assert!(!walk_clip.curves().contains_key(&armature_target));

        let started = Instant::now();
        while app.world().get::<AvatarProcessed>(build).is_none() {
            assert!(started.elapsed() < Duration::from_secs(60));
            app.update();
        }
        let outfit_armature = bone(app.world_mut(), build, "Armature");
        assert!(body_plays(app.world(), owner, &URN_WALK));
        assert_eq!(transform(&app, ghost_armature), ghost_rest);
        assert_eq!(transform(&app, outfit_armature), outfit_rest);

        // During the handover the same emote can turn both skeletons.
        play(&mut app, &emote);
        for armature in [ghost_armature, outfit_armature] {
            assert!(transform(&app, armature).rotation.abs_diff_eq(tilt, 1e-5));
        }
        play(&mut app, &URN_WALK);
        finish_transition(&mut app);
        assert_eq!(transform(&app, ghost_armature), ghost_rest);
        assert_eq!(transform(&app, outfit_armature), outfit_rest);
    }

    #[test]
    fn a_ghost_walks_before_the_outfit_resolves_and_keeps_its_stride_at_handover() {
        use common::structs::{
            EmoteCommand, EmoteMask, SceneDrivenAnim, SceneDrivenAnimationRequest,
        };

        let (mut app, owner) = dressed_ghost();
        let world = app.world_mut();
        let ghost = world.get::<AvatarGhost>(owner).unwrap().body;
        let leg = bone(world, ghost, "Avatar_LeftLeg");
        for (urn, speed) in [(&*URN_WALK, 1.5), (&*URN_RUN, 5.0)] {
            app.world_mut()
                .get_mut::<AvatarDynamicState>(owner)
                .unwrap()
                .velocity = Vec3::NEG_Z * speed;
            let started = Instant::now();
            while !body_plays(app.world(), owner, urn) {
                app.update();
                assert!(
                    started.elapsed() < Duration::from_secs(60),
                    "never played {urn}"
                );
            }
            for _ in 0..5 {
                app.update();
            }
            let pose = app.world().get::<Transform>(leg).unwrap().rotation;
            for _ in 0..3 {
                app.update();
            }
            assert!(pose.angle_between(app.world().get::<Transform>(leg).unwrap().rotation) > 0.01);
        }

        // The movement scene can override the velocity selection while the ghost is visible.
        app.world_mut().entity_mut(owner).insert(SceneDrivenAnim {
            active: Some(SceneDrivenAnimationRequest {
                urn: URN_WALK.as_str().to_owned(),
                speed: 0.75,
                r#loop: true,
                ..default()
            }),
        });
        // The walk glTF includes a reference mesh. Its scene spawns on the first frame
        // and the clip starts once the scene is ready.
        app.update();
        app.update();
        let world = app.world_mut();
        assert!(body_plays(world, owner, &URN_WALK));
        let node = world
            .get::<AnimationTransitions>(owner)
            .unwrap()
            .get_main_animation()
            .unwrap();
        let walk = world
            .get::<AnimationPlayer>(owner)
            .unwrap()
            .animation(node)
            .unwrap();
        assert_eq!(walk.speed(), 0.75);
        let elapsed = walk.elapsed();
        let build = add_outfit(world, owner);
        for _ in 0..40 {
            app.update();
        }
        let world = app.world();
        assert!(world.get::<AvatarProcessed>(build).is_some());
        assert!(!world.get::<AvatarGhost>(owner).unwrap().showing());
        assert!(world.get_entity(leg).is_err());
        assert!(body_plays(world, owner, &URN_WALK));
        let walk = world
            .get::<AnimationPlayer>(owner)
            .unwrap()
            .animation(node)
            .unwrap();
        assert!(
            walk.elapsed() >= elapsed + 39.0 * FRAME,
            "the stride restarted"
        );

        // Hold one walk frame. A masked emote should move the outfit's arm but
        // leave its leg at the same point in the stride.
        let world = app.world_mut();
        let arm = bone(world, build, "Avatar_LeftArm");
        let leg = bone(world, build, "Avatar_LeftLeg");
        let mut scene = world.get_mut::<SceneDrivenAnim>(owner).unwrap();
        let request = scene.active.as_mut().unwrap();
        request.speed = 0.0;
        request.seek = Some(0.25);
        app.update();
        let rotation = |app: &App, e| app.world().get::<Transform>(e).unwrap().rotation;
        let (arm_before, leg_before) = (rotation(&app, arm), rotation(&app, leg));
        app.world_mut().entity_mut(owner).insert(EmoteCommand {
            urn: URN_IDLE.as_str().to_owned(),
            timestamp: 1,
            r#loop: true,
            mask: EmoteMask::UpperBody,
        });
        for _ in 0..10 {
            app.update();
        }
        assert!(arm_before.angle_between(rotation(&app, arm)) > 0.01);
        assert!(leg_before.abs_diff_eq(rotation(&app, leg), 0.00001));
    }

    #[test]
    fn a_dressed_ghost_is_culled_by_its_joints() {
        let (mut app, _) = dressed_ghost();
        let world = app.world_mut();
        let mut meshes = world.query::<(&Mesh3d, Has<DynamicSkinnedMeshBounds>)>();
        let marked: Vec<bool> = meshes.iter(world).map(|(_, marked)| marked).collect();
        // feet, hands, head, lower and upper body
        assert_eq!(marked, [true; 5]);
        let assets = world.resource::<Assets<Mesh>>();
        for (mesh, _) in meshes.iter(world) {
            assert!(assets.get(mesh).unwrap().skinned_mesh_bounds().is_some());
        }
    }

    /// The ghost's shader, and the avatar shaders with the reveal clip, compile on this machine's
    /// adapter, in a renderer with no window: a dressed ghost (the skinned body in the ghost
    /// material), a revealed toon scene-material mesh and a revealed mask mesh in front of two
    /// cameras with the prepasses, one with an environment map (as the sky envmap gives every
    /// camera that draws the sky, so the toon ambient lookup compiles) and one without (as the
    /// avatar preview's), and a shadowing light. Needs a GPU. The avatar shader CI step runs it explicitly.
    ///
    /// ```text
    /// cargo test -p avatar ghost_and_reveal_shaders -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "needs a GPU; run with --ignored"]
    fn ghost_and_reveal_shaders_compile() {
        use bevy::{
            asset::RenderAssetUsages,
            core_pipeline::prepass::{DepthPrepass, NormalPrepass},
            image::Image,
            render::{
                camera::RenderTarget,
                render_resource::{
                    CachedPipelineState, Extent3d, PipelineCache, PipelineDescriptor, ShaderDefVal,
                    TextureDimension, TextureFormat, TextureViewDescriptor, TextureViewDimension,
                },
                RenderApp,
            },
        };
        use pipeline_test::{
            assert_web_binding_budget, compile_pipelines, headless_app, render_target,
        };
        use scene_material::{
            SceneBound, SceneBounds, SCENE_MATERIAL_OUTLINE_MESH_TAG, SCENE_MATERIAL_TOON_MESH_TAG,
        };

        let mut app = headless_app();
        app.add_plugins((
            MaterialPlugin::<SceneMaterial>::default(),
            crate::mask_material::MaskMaterialPlugin,
            GhostAvatarPlugin,
        ));
        // spawn_ghosts reads the ghosts setting
        app.insert_resource(AppConfig::default());
        app.finish();
        app.cleanup();
        load_ghost_body_in(&mut app);

        let target = render_target(&mut app);
        let bare_target = render_target(&mut app);
        let no_prepass_target = render_target(&mut app);
        let world = app.world_mut();
        scene_material::SceneBoundPlugin::init_buffers(world);
        let texture = world.resource_mut::<Assets<Image>>().add(Image::new_fill(
            Extent3d::default(),
            TextureDimension::D2,
            &[255, 255, 255, 255],
            TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::all(),
        ));
        // a sky envmap, so the materials' environment map overrides compile too
        let mut envmap = Image::new_fill(
            Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 6,
            },
            TextureDimension::D2,
            &[128, 128, 128, 255],
            TextureFormat::Rgba8UnormSrgb,
            RenderAssetUsages::all(),
        );
        envmap.texture_view_descriptor = Some(TextureViewDescriptor {
            dimension: Some(TextureViewDimension::Cube),
            ..default()
        });
        let envmap = world.resource_mut::<Assets<Image>>().add(envmap);
        let cube = world
            .resource_mut::<Assets<Mesh>>()
            .add(Cuboid::new(0.5, 1.0, 0.5));
        let ghost = world
            .resource_mut::<Assets<GhostMaterial>>()
            .add(GhostMaterial {
                color: LinearRgba::BLUE,
                reveal: Vec4::new(1.0, 1.0, 1.0, 0.0),
            });
        let scene = world
            .resource_mut::<Assets<SceneMaterial>>()
            .add(SceneMaterial {
                base: StandardMaterial::default(),
                extension: SceneBound::new_unbounded(),
            });
        let mask = world
            .resource_mut::<Assets<MaskMaterial>>()
            .add(MaskMaterial::new(
                Color::WHITE,
                texture.clone(),
                texture,
                &SceneBounds::unbounded(),
                0.0,
            ));

        world.spawn((
            Camera3d::default(),
            Camera {
                target: RenderTarget::Image(target.into()),
                ..default()
            },
            DepthPrepass,
            NormalPrepass,
            bevy::pbr::environment_map::EnvironmentMapLight {
                diffuse_map: envmap.clone(),
                specular_map: envmap,
                ..default()
            },
            Transform::from_xyz(0.0, 1.0, 4.0).looking_at(Vec3::Y, Vec3::Y),
        ));
        // no environment map: the toon light falls back to its floor. The camera above also
        // draws without one until its cube map is uploaded; this one keeps the variant drawn
        world.spawn((
            Camera3d::default(),
            Camera {
                target: RenderTarget::Image(bare_target.into()),
                ..default()
            },
            DepthPrepass,
            NormalPrepass,
            Transform::from_xyz(0.0, 1.0, 4.0).looking_at(Vec3::Y, Vec3::Y),
        ));
        // no prepasses, as a camera has with the outline setting off: the outline reads them,
        // so the materials compile without those reads
        world.spawn((
            Camera3d::default(),
            Camera {
                target: RenderTarget::Image(no_prepass_target.into()),
                ..default()
            },
            Transform::from_xyz(0.0, 1.0, 4.0).looking_at(Vec3::Y, Vec3::Y),
        ));
        world.spawn((
            DirectionalLight {
                shadows_enabled: true,
                ..default()
            },
            Transform::from_xyz(1.0, 3.0, 1.0).looking_at(Vec3::ZERO, Vec3::Y),
        ));
        // a ghost, as spawn_ghosts spawns one; dress_ghosts dresses it
        let owner = world
            .spawn((Transform::default(), Visibility::Inherited))
            .id();
        world.spawn((
            ChildOf(owner),
            Transform::default(),
            Visibility::Hidden,
            GhostDressing {
                material: ghost,
                scene: None,
            },
        ));
        let revealed = reveal_mesh_tag(SCENE_MATERIAL_TOON_MESH_TAG, 1.0);
        world.spawn((
            Mesh3d(cube.clone()),
            MeshMaterial3d(scene),
            MeshTag(revealed),
            Transform::from_xyz(-1.0, 0.5, 0.0),
        ));
        // a face mask with and without the avatar outline, which it reads from its tag
        for (i, outline) in [SCENE_MATERIAL_OUTLINE_MESH_TAG, 0].into_iter().enumerate() {
            world.spawn((
                Mesh3d(cube.clone()),
                MeshMaterial3d(mask.clone()),
                MeshTag(revealed | outline),
                Transform::from_xyz(1.0 + i as f32, 0.5, 0.0),
            ));
        }

        let started = Instant::now();
        while app.world().get::<AnimationPlayer>(owner).is_none() {
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "the ghost never dressed"
            );
            app.update();
        }
        // a few frames queue every pipeline; then they compile in the background
        let ok = compile_pipelines(&mut app);
        assert_web_binding_budget::<GhostMaterial>(&app);
        assert_web_binding_budget::<MaskMaterial>(&app);
        // the skinned ghost, the scene material's main, prepass and shadow passes, the mask
        // material
        assert!(ok >= 5, "only {ok} pipelines compiled");

        // the main passes of the scene material and of the mask material compiled with the toon
        // defs, both with and without the environment map (the toon ambient lookup only exists
        // with it) and both with and without the depth prepass (the outline only reads it where
        // it exists)
        let has = |defs: &[ShaderDefVal], name: &str| {
            defs.iter().any(|def| match def {
                ShaderDefVal::Bool(def_name, true) | ShaderDefVal::UInt(def_name, _) => {
                    def_name == name
                }
                _ => false,
            })
        };
        let cache = app.sub_app(RenderApp).world().resource::<PipelineCache>();
        for name in ["bound_material.wgsl", "mask_material.wgsl"] {
            let shader = app
                .world()
                .resource::<AssetServer>()
                .get_handle::<Shader>(format!("embedded://shaders/{name}"))
                .unwrap_or_else(|| panic!("{name} loaded"))
                .id();
            let toon_variants = cache
                .pipelines()
                .filter(|pipeline| matches!(pipeline.state, CachedPipelineState::Ok(_)))
                .filter_map(|pipeline| match &pipeline.descriptor {
                    PipelineDescriptor::RenderPipelineDescriptor(descriptor) => {
                        descriptor.fragment.as_ref()
                    }
                    _ => None,
                })
                .filter(|fragment| {
                    fragment.shader.id() == shader
                        && has(&fragment.shader_defs, "TOON_LIGHT_UNIT_LUX")
                })
                .map(|fragment| {
                    (
                        has(&fragment.shader_defs, "ENVIRONMENT_MAP"),
                        has(&fragment.shader_defs, "DEPTH_PREPASS"),
                    )
                })
                .collect::<Vec<_>>();
            for present in [true, false] {
                assert!(
                    toon_variants.iter().any(|variant| variant.0 == present),
                    "no {name} toon main pass with the environment map {present}, of \
                     (environment map, depth prepass): {toon_variants:?}"
                );
                assert!(
                    toon_variants.iter().any(|variant| variant.1 == present),
                    "no {name} toon main pass with the depth prepass {present}, of \
                     (environment map, depth prepass): {toon_variants:?}"
                );
            }
        }
    }
}
