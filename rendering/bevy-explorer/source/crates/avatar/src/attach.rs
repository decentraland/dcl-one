use std::marker::PhantomData;

use alloy_core::primitives::Address;
use bevy::{
    app::{HierarchyPropagatePlugin, Propagate},
    ecs::{entity::Entities, system::SystemParam},
    platform::collections::HashMap,
    prelude::*,
    render::mesh::MeshTag,
};

use common::{
    sets::SceneSets,
    structs::{AttachPoints, PrimaryUser},
    util::TryPushChildrenEx,
};
use comms::global_crdt::{CrdtContexts, ForeignPlayer};
use dcl_component::{
    proto_components::sdk::components::{AvatarAnchorPointType, PbAvatarAttach},
    SceneComponentId,
};
use dcl_types::interface::ComponentPosition;
use scene_material::{SceneMaterial, SCENE_MATERIAL_NO_DITHERING_MESH_TAG};
use scene_runner::{
    renderer_context::RendererSceneContext,
    update_world::{
        mesh_collider::DisableCollisions,
        transform_and_parent::{AvatarAttachStage, ParentPositionSync},
        visibility::VisibilityComponent,
        AddCrdtInterfaceExt,
    },
    SceneEntity,
};

use crate::AvatarShape;

pub struct AttachPlugin;

impl Plugin for AttachPlugin {
    fn build(&self, app: &mut App) {
        app.add_crdt_lww_component::<PbAvatarAttach, AvatarAttachment>(
            SceneComponentId::AVATAR_ATTACHMENT,
            ComponentPosition::Any,
        );
        app.add_systems(
            Update,
            (update_attached, undither_materials_on_attached_items).in_set(SceneSets::PostLoop),
        );
        app.add_plugins(HierarchyPropagatePlugin::<AttachedToPlayer>::default());
    }
}

#[derive(Component, Clone, PartialEq)]
pub struct AttachedToPlayer {
    pub is_primary: bool,
}

#[derive(Component, Debug)]
pub struct AvatarAttachment(pub PbAvatarAttach);

impl From<PbAvatarAttach> for AvatarAttachment {
    fn from(value: PbAvatarAttach) -> Self {
        Self(value)
    }
}

pub fn update_attached(
    mut commands: Commands,
    attachments: Query<(
        Entity,
        Ref<AvatarAttachment>,
        Option<&ParentPositionSync<AvatarAttachStage>>,
    )>,
    mut removed_attachments: RemovedComponents<AvatarAttachment>,
    visibility_component: Query<&VisibilityComponent>,
    primary_user: Query<(Entity, &AttachPoints), With<PrimaryUser>>,
    all_users: Query<(Entity, &AttachPoints, &AvatarShape, Has<PrimaryUser>)>,
    // an avatar appeared or changed this frame: retry attachments that missed
    // their target, or whose target has since despawned
    changed_avatars: Query<(), Or<(Added<AttachPoints>, Changed<AvatarShape>)>>,
    entities: &Entities,
) {
    detach(
        &mut commands,
        &mut removed_attachments,
        &visibility_component,
    );

    let retry = !changed_avatars.is_empty();
    for (ent, attach, current_sync) in attachments.iter() {
        if !attach.is_changed()
            && (!retry || current_sync.is_some_and(|sync| entities.contains(sync.sync_to)))
        {
            continue;
        }
        let (is_primary, player, attach_points) = match attach.0.avatar_id.as_ref() {
            None => {
                let Ok((player, data)) = primary_user.single() else {
                    warn!("no primary user");
                    continue;
                };
                (true, player, data)
            }
            Some(id) => {
                let id = id.to_lowercase();
                let Some((player, attach_points, _, has_primary)) = all_users
                    .iter()
                    .find(|(_, _, avatar_shape, _)| avatar_shape.0.id.to_lowercase() == id)
                else {
                    if attach.is_changed() {
                        warn!("avatar shape id {:?} not found", id);
                        warn!(
                            "available avatar shapes: {:?}",
                            all_users
                                .iter()
                                .map(|(_, _, avatar_shape, _)| &avatar_shape.0.id)
                                .collect::<Vec<_>>()
                        );
                    }
                    continue;
                };
                (has_primary, player, attach_points)
            }
        };

        let sync_entity = anchor_entity(attach_points, attach.0.anchor_point_id());

        let mut commands = commands.entity(ent);
        commands.try_insert((
            ParentPositionSync::<AvatarAttachStage>::new_with_scene_writeback(sync_entity, player),
            DisableCollisions,
            AttachedToPlayer { is_primary },
        ));
        debug!("syncing {ent:?} to {sync_entity:?}");
    }
}

/// Undoes an attachment whose `AvatarAttach` went.
fn detach(
    commands: &mut Commands,
    removed_attachments: &mut RemovedComponents<AvatarAttachment>,
    visibility_component: &Query<&VisibilityComponent>,
) {
    for removed in removed_attachments.read() {
        unsync(commands, removed, visibility_component);
    }
}

/// Stops `entity` following a player.
fn unsync(
    commands: &mut Commands,
    entity: Entity,
    visibility_component: &Query<&VisibilityComponent>,
) {
    if let Ok(mut commands) = commands.get_entity(entity) {
        commands.remove::<(
            ParentPositionSync<AvatarAttachStage>,
            DisableCollisions,
            Propagate<AttachedToPlayer>,
        )>();

        //restore visiblity after it got overwritten by the attach-parent
        let required_visibility = match visibility_component.get(entity) {
            Ok(VisibilityComponent(inner)) => match inner.visible.unwrap_or(true) {
                true => Visibility::Visible,
                false => Visibility::Hidden,
            },
            Err(_) => Visibility::Inherited,
        };

        commands.try_insert(required_visibility);
    }
}

fn anchor_entity(attach_points: &AttachPoints, anchor: AvatarAnchorPointType) -> Entity {
    match anchor {
        AvatarAnchorPointType::AaptPosition => attach_points.position,
        AvatarAnchorPointType::AaptNameTag => attach_points.nametag,
        AvatarAnchorPointType::AaptHead => attach_points.head,
        AvatarAnchorPointType::AaptNeck => attach_points.neck,
        AvatarAnchorPointType::AaptSpine => attach_points.spine,
        AvatarAnchorPointType::AaptSpine1 => attach_points.spine_1,
        AvatarAnchorPointType::AaptSpine2 => attach_points.spine_2,
        AvatarAnchorPointType::AaptHip => attach_points.hip,
        AvatarAnchorPointType::AaptLeftShoulder => attach_points.left_shoulder,
        AvatarAnchorPointType::AaptLeftArm => attach_points.left_arm,
        AvatarAnchorPointType::AaptLeftForearm => attach_points.left_forearm,
        AvatarAnchorPointType::AaptLeftHand => attach_points.left_hand,
        AvatarAnchorPointType::AaptLeftHandIndex => attach_points.left_hand_index,
        AvatarAnchorPointType::AaptRightShoulder => attach_points.right_shoulder,
        AvatarAnchorPointType::AaptRightArm => attach_points.righ_arm,
        AvatarAnchorPointType::AaptRightForearm => attach_points.right_forearm,
        AvatarAnchorPointType::AaptRightHand => attach_points.right_hand,
        AvatarAnchorPointType::AaptRightHandIndex => attach_points.right_hand_index,
        AvatarAnchorPointType::AaptLeftUpLeg => attach_points.left_thigh,
        AvatarAnchorPointType::AaptLeftLeg => attach_points.left_shin,
        AvatarAnchorPointType::AaptLeftFoot => attach_points.left_foot,
        AvatarAnchorPointType::AaptLeftToeBase => attach_points.left_toe_base,
        AvatarAnchorPointType::AaptRightUpLeg => attach_points.right_thigh,
        AvatarAnchorPointType::AaptRightLeg => attach_points.right_shin,
        AvatarAnchorPointType::AaptRightFoot => attach_points.right_foot,
        AvatarAnchorPointType::AaptRightToeBase => attach_points.right_toe_base,
    }
}

/// `AvatarAttach` on an engine that draws no avatars (the server): an attached entity follows a
/// remote player, named by `avatarId`, from that player's root. There is no local avatar, so an
/// attachment without `avatarId` follows nobody.
pub struct ServerAttachPlugin;

impl Plugin for ServerAttachPlugin {
    fn build(&self, app: &mut App) {
        app.add_crdt_lww_component::<PbAvatarAttach, AvatarAttachment>(
            SceneComponentId::AVATAR_ATTACHMENT,
            ComponentPosition::Any,
        );
        app.add_systems(Update, update_server_attached.in_set(SceneSets::PostLoop));
    }
}

/// Anchors for a player without a body. No skeleton runs here, so each bone anchor sits on the
/// player's vertical axis at about its height on a standing avatar (root at the feet), with the
/// root's rotation; position and name tag are where the client puts them.
fn server_attach_points(commands: &mut Commands) -> AttachPoints {
    let mut at = |height: f32| {
        commands
            .spawn((
                Transform::from_translation(Vec3::Y * height),
                Visibility::default(),
            ))
            .id()
    };
    AttachPoints {
        position: at(0.0),
        nametag: at(2.2),
        head: at(1.65),
        neck: at(1.5),
        spine: at(1.05),
        spine_1: at(1.2),
        spine_2: at(1.35),
        hip: at(0.95),
        left_shoulder: at(1.45),
        left_arm: at(1.4),
        left_forearm: at(1.15),
        left_hand: at(0.9),
        left_hand_index: at(0.8),
        right_shoulder: at(1.45),
        righ_arm: at(1.4),
        right_forearm: at(1.15),
        right_hand: at(0.9),
        right_hand_index: at(0.8),
        left_thigh: at(0.9),
        left_shin: at(0.5),
        left_foot: at(0.1),
        left_toe_base: at(0.0),
        right_thigh: at(0.9),
        right_shin: at(0.5),
        right_foot: at(0.1),
        right_toe_base: at(0.0),
    }
}

#[derive(SystemParam)]
struct ServerAttachments<'w, 's> {
    commands: Commands<'w, 's>,
    attachments: Query<
        'w,
        's,
        (
            Entity,
            Ref<'static, AvatarAttachment>,
            Option<&'static SceneEntity>,
            Option<&'static ParentPositionSync<AvatarAttachStage>>,
        ),
    >,
    removed_attachments: RemovedComponents<'w, 's, AvatarAttachment>,
    visibility_component: Query<'w, 's, &'static VisibilityComponent>,
    scenes: Query<'w, 's, &'static RendererSceneContext>,
    crdt_contexts: Option<Res<'w, CrdtContexts>>,
    entities: &'w Entities,
}

/// [`update_attached`] for the server: the target is the remote player with the `avatarId`
/// address in the attaching scene's crdt context.
fn update_server_attached(
    attachments: ServerAttachments,
    players: Query<(Entity, &ForeignPlayer, Option<&AttachPoints>)>,
    new_players: Query<(), Added<ForeignPlayer>>,
) {
    attachments.retarget(
        players
            .iter()
            .map(|(player, foreign, points)| (player, foreign.context, foreign.address, points)),
        !new_players.is_empty(),
    );
}

impl ServerAttachments<'_, '_> {
    /// `players` are `(entity, crdt context, address, anchors)`; `retry` when a player arrived.
    fn retarget<'a>(
        mut self,
        players: impl Iterator<Item = (Entity, Entity, Address, Option<&'a AttachPoints>)> + Clone,
        retry: bool,
    ) {
        detach(
            &mut self.commands,
            &mut self.removed_attachments,
            &self.visibility_component,
        );

        // anchors are made for a player only once something attaches to them
        let mut new_points = HashMap::<Entity, AttachPoints>::default();
        for (ent, attach, scene_entity, current_sync) in self.attachments.iter() {
            if !attach.is_changed()
                && (!retry || current_sync.is_some_and(|sync| self.entities.contains(sync.sync_to)))
            {
                continue;
            }
            let context = scene_entity
                .and_then(|scene_entity| self.scenes.get(scene_entity.root).ok())
                .zip(self.crdt_contexts.as_ref())
                .and_then(|(scene, contexts)| contexts.try_for_scene_hash(&scene.hash));
            let target = attach
                .0
                .avatar_id
                .as_ref()
                .zip(context)
                .and_then(|(id, context)| {
                    let id = id.to_lowercase();
                    players
                        .clone()
                        .filter(|(_, player_context, address, _)| {
                            *player_context == context && format!("{address:#x}") == id
                        })
                        .min_by_key(|(player, ..)| *player)
                });
            let Some((player, _, _, points)) = target else {
                if attach.is_changed() {
                    debug!(
                        "{ent:?}: AvatarAttach target {:?} not found",
                        attach.0.avatar_id
                    );
                }
                if current_sync.is_some() {
                    unsync(&mut self.commands, ent, &self.visibility_component);
                }
                continue;
            };

            let anchor = attach.0.anchor_point_id();
            let sync_entity = match points {
                Some(points) => anchor_entity(points, anchor),
                None => anchor_entity(
                    new_points
                        .entry(player)
                        .or_insert_with(|| server_attach_points(&mut self.commands)),
                    anchor,
                ),
            };
            self.commands.entity(ent).try_insert((
                ParentPositionSync::<AvatarAttachStage>::new_with_scene_writeback(
                    sync_entity,
                    player,
                ),
                DisableCollisions,
            ));
            debug!("syncing {ent:?} to {sync_entity:?}");
        }

        for (player, points) in new_points {
            self.commands
                .entity(player)
                .try_push_children(&points.entities())
                .try_insert(points);
        }
    }
}

#[derive(Component)]
struct DitheredMaterial<M: Asset> {
    previous_mesh_tag: u32,
    _phantom_data: PhantomData<M>,
}

fn undither_materials_on_attached_items(
    mut commands: Commands,
    mut new: Query<
        (Entity, &mut MeshTag, &AttachedToPlayer),
        (
            With<MeshMaterial3d<SceneMaterial>>,
            Without<DitheredMaterial<SceneMaterial>>,
        ),
    >,
    mut old: Query<
        (Entity, &mut MeshTag, &DitheredMaterial<SceneMaterial>),
        (
            With<MeshMaterial3d<SceneMaterial>>,
            Without<AttachedToPlayer>,
        ),
    >,
) {
    for (ent, mut mesh_tag, attached) in new.iter_mut() {
        commands
            .entity(ent)
            .try_insert(DitheredMaterial::<SceneMaterial> {
                previous_mesh_tag: mesh_tag.0,
                _phantom_data: PhantomData,
            });

        if attached.is_primary {
            mesh_tag.0 |= SCENE_MATERIAL_NO_DITHERING_MESH_TAG;
        }
    }

    for (ent, mut mesh_tag, dithered) in old.iter_mut() {
        mesh_tag.0 = dithered.previous_mesh_tag;
        commands
            .entity(ent)
            .try_remove::<DitheredMaterial<SceneMaterial>>();
    }
}

#[cfg(test)]
mod tests {
    use dcl_types::SceneId;
    use scene_runner::update_world::transform_and_parent::parent_position_sync;

    use super::*;

    const ADDRESS: &str = "0x00000000000000000000000000000000000000aa";
    const OTHER_ADDRESS: &str = "0x00000000000000000000000000000000000000bb";

    /// Stands in for comms' `ForeignPlayer`, which only comms can build.
    #[derive(Component)]
    struct TestForeignPlayer {
        context: Entity,
        address: Address,
    }

    /// The attaching scene's root and its crdt context.
    #[derive(Resource, Clone, Copy)]
    struct TestScene {
        root: Entity,
        context: Entity,
    }

    fn update_test_attached(
        attachments: ServerAttachments,
        players: Query<(Entity, &TestForeignPlayer, Option<&AttachPoints>)>,
        new_players: Query<(), Added<TestForeignPlayer>>,
    ) {
        attachments.retarget(
            players
                .iter()
                .map(|(player, test, points)| (player, test.context, test.address, points)),
            !new_players.is_empty(),
        );
    }

    fn server_app() -> App {
        let mut app = App::new();
        app.add_systems(Update, update_test_attached)
            .add_systems(PostUpdate, parent_position_sync::<AvatarAttachStage>);
        let world = app.world_mut();
        let root = world.spawn(Transform::default()).id();
        world.entity_mut(root).insert(RendererSceneContext::new(
            SceneId(root),
            "scene".to_owned(),
            String::new(),
            false,
            0,
            String::new(),
            IVec2::ZERO,
            default(),
            Vec::new(),
            default(),
            Vec::new(),
            root,
            0.,
            false,
            "",
            false,
            false,
        ));
        let context = world.spawn_empty().id();
        world.insert_resource(CrdtContexts(HashMap::from_iter([(
            "scene".to_owned(),
            context,
        )])));
        world.insert_resource(TestScene { root, context });
        app
    }

    fn scene(app: &App) -> TestScene {
        *app.world().resource::<TestScene>()
    }

    fn spawn_player_in(app: &mut App, context: Entity, at: Vec3) -> Entity {
        app.world_mut()
            .spawn((
                Transform::from_translation(at),
                Visibility::default(),
                TestForeignPlayer {
                    context,
                    address: ADDRESS.parse().unwrap(),
                },
            ))
            .id()
    }

    fn spawn_player(app: &mut App, at: Vec3) -> Entity {
        let context = scene(app).context;
        spawn_player_in(app, context, at)
    }

    fn spawn_attached(
        app: &mut App,
        avatar_id: Option<&str>,
        anchor: AvatarAnchorPointType,
    ) -> Entity {
        let root = scene(app).root;
        app.world_mut()
            .spawn((
                ChildOf(root),
                SceneEntity {
                    root,
                    scene_id: SceneId(root),
                    id: dcl_component::SceneEntityId::new(512, 0),
                },
                Transform::default(),
                Visibility::default(),
                AvatarAttachment(PbAvatarAttach {
                    avatar_id: avatar_id.map(str::to_owned),
                    anchor_point_id: anchor as i32,
                }),
            ))
            .id()
    }

    fn set_avatar_id(app: &mut App, attached: Entity, avatar_id: Option<&str>) {
        app.world_mut()
            .get_mut::<AvatarAttachment>(attached)
            .unwrap()
            .0
            .avatar_id = avatar_id.map(str::to_owned);
    }

    fn move_player(app: &mut App, player: Entity, to: Vec3) {
        app.world_mut()
            .get_mut::<Transform>(player)
            .unwrap()
            .translation = to;
    }

    fn translation(app: &App, entity: Entity) -> Vec3 {
        app.world().get::<Transform>(entity).unwrap().translation
    }

    fn is_synced(app: &App, entity: Entity) -> bool {
        app.world()
            .get::<ParentPositionSync<AvatarAttachStage>>(entity)
            .is_some()
    }

    #[test]
    fn an_attached_entity_follows_the_player_named_by_its_avatar_id() {
        let mut app = server_app();
        let player = spawn_player(&mut app, Vec3::new(10.0, 0.0, 5.0));
        let attached = spawn_attached(
            &mut app,
            Some(&ADDRESS.to_uppercase().replace("0X", "0x")),
            AvatarAnchorPointType::AaptPosition,
        );

        app.update();
        assert_eq!(translation(&app, attached), Vec3::new(10.0, 0.0, 5.0));
        assert!(app.world().get::<DisableCollisions>(attached).is_some());

        move_player(&mut app, player, Vec3::new(20.0, 1.0, 5.0));
        app.update();
        assert_eq!(translation(&app, attached), Vec3::new(20.0, 1.0, 5.0));
    }

    #[test]
    fn a_player_gets_anchors_only_once_something_attaches_to_them() {
        let mut app = server_app();
        let player = spawn_player(&mut app, Vec3::ZERO);
        app.update();
        assert!(app.world().get::<AttachPoints>(player).is_none());

        spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptHead);
        spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptPosition);
        app.update();
        assert!(app.world().get::<AttachPoints>(player).is_some());
        assert_eq!(app.world().get::<Children>(player).unwrap().len(), 26);
    }

    #[test]
    fn an_attachment_made_before_its_player_arrives_follows_the_player_once_it_does() {
        let mut app = server_app();
        let attached = spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptHead);
        app.update();
        assert!(!is_synced(&app, attached));

        spawn_player(&mut app, Vec3::new(3.0, 0.0, 4.0));
        app.update();
        assert_eq!(translation(&app, attached), Vec3::new(3.0, 1.65, 4.0));
    }

    #[test]
    fn a_player_in_another_rooms_context_is_not_followed() {
        let mut app = server_app();
        let other_context = app.world_mut().spawn_empty().id();
        spawn_player_in(&mut app, other_context, Vec3::new(3.0, 0.0, 4.0));
        let attached = spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptPosition);

        app.update();
        assert!(!is_synced(&app, attached));
        assert_eq!(translation(&app, attached), Vec3::ZERO);
    }

    #[test]
    fn an_attachment_whose_scene_has_no_crdt_context_follows_nobody() {
        let mut app = server_app();
        spawn_player(&mut app, Vec3::new(3.0, 0.0, 4.0));
        app.world_mut().remove_resource::<CrdtContexts>();
        let attached = spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptPosition);

        app.update();
        assert!(!is_synced(&app, attached));
    }

    #[test]
    fn an_attachment_without_an_avatar_id_follows_nobody_on_the_server() {
        let mut app = server_app();
        spawn_player(&mut app, Vec3::new(8.0, 0.0, 8.0));
        let attached = spawn_attached(&mut app, None, AvatarAnchorPointType::AaptPosition);

        app.update();
        assert!(!is_synced(&app, attached));
        assert_eq!(translation(&app, attached), Vec3::ZERO);
    }

    #[test]
    fn clearing_the_avatar_id_stops_the_following() {
        let mut app = server_app();
        let player = spawn_player(&mut app, Vec3::new(1.0, 0.0, 1.0));
        let attached = spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptPosition);
        app.update();
        assert!(is_synced(&app, attached));

        set_avatar_id(&mut app, attached, None);
        move_player(&mut app, player, Vec3::new(9.0, 0.0, 9.0));
        app.update();

        assert!(!is_synced(&app, attached));
        assert!(app.world().get::<DisableCollisions>(attached).is_none());
        assert_eq!(translation(&app, attached), Vec3::new(1.0, 0.0, 1.0));
    }

    #[test]
    fn naming_an_absent_player_stops_following_the_previous_one() {
        let mut app = server_app();
        let player = spawn_player(&mut app, Vec3::new(1.0, 0.0, 1.0));
        let attached = spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptPosition);
        app.update();
        assert!(is_synced(&app, attached));

        set_avatar_id(&mut app, attached, Some(OTHER_ADDRESS));
        move_player(&mut app, player, Vec3::new(9.0, 0.0, 9.0));
        app.update();

        assert!(!is_synced(&app, attached));
        assert!(app.world().get::<DisableCollisions>(attached).is_none());
        assert_eq!(translation(&app, attached), Vec3::new(1.0, 0.0, 1.0));
    }

    #[test]
    fn removing_the_attachment_stops_the_following() {
        let mut app = server_app();
        let player = spawn_player(&mut app, Vec3::new(1.0, 0.0, 1.0));
        let attached = spawn_attached(&mut app, Some(ADDRESS), AvatarAnchorPointType::AaptPosition);
        app.update();

        app.world_mut()
            .entity_mut(attached)
            .remove::<AvatarAttachment>();
        move_player(&mut app, player, Vec3::new(9.0, 0.0, 9.0));
        app.update();

        assert!(app.world().get::<DisableCollisions>(attached).is_none());
        assert_eq!(translation(&app, attached), Vec3::new(1.0, 0.0, 1.0));
    }
}
