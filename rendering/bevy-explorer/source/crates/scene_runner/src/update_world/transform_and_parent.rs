use std::marker::PhantomData;

use bevy::{
    app::Propagate,
    ecs::system::SystemParam,
    platform::{
        collections::{hash_map::Entry, HashMap, HashSet},
        hash::FixedHasher,
    },
    prelude::*,
    render::camera::CameraUpdateSystem,
    transform::plugins::propagate_transforms,
};
use common::{anim_last_system, sets::PostUpdateSets, util::ModifyComponentExt};
use dcl_types::{
    crdt::lww::CrdtLWWState,
    interface::{ComponentPosition, CrdtType},
};

use crate::{
    initialize_scene::process_scene_lifecycle,
    primary_entities::PrimaryEntities,
    update_world::{
        avatar_modifier_area::AvatarHiddenByAreas,
        gltf_container::GltfLinkSet,
        visibility::{AncestorVisibility, VisibilityComponent},
    },
    DeletedSceneEntities, RendererSceneContext, SceneEntity, SceneLoopSchedule, TargetParent,
};
use common::sets::SceneLoopSets;
use dcl_component::{
    transform_and_parent::DclTransformAndParent, DclReader, DclWriter, FromDclReader,
    SceneComponentId, SceneEntityId,
};

use super::{AddCrdtInterfaceExt, CrdtStateComponent};

pub struct TransformAndParentPlugin;

impl Plugin for TransformAndParentPlugin {
    fn build(&self, app: &mut App) {
        app.configure_sets(
            PostUpdate,
            (
                PostUpdateSets::EarlyTransformPropagate,
                PostUpdateSets::EarlyBillboard,
                PostUpdateSets::ColliderUpdate,
                PostUpdateSets::PlayerUpdate,
                PostUpdateSets::CameraUpdate,
                PostUpdateSets::InverseKinematics,
                PostUpdateSets::SpringBones,
                PostUpdateSets::Nametag,
                PostUpdateSets::AttachSync,
                PostUpdateSets::Billboard,
                PostUpdateSets::CameraFit,
            )
                .chain()
                .after(GltfLinkSet)
                .after(anim_last_system!())
                .before(TransformSystem::TransformPropagate)
                .before(process_scene_lifecycle),
        );
        app.configure_sets(
            PostUpdate,
            PostUpdateSets::CameraFit.after(CameraUpdateSystem),
        );

        app.add_crdt_lww_interface::<DclTransformAndParent>(
            SceneComponentId::TRANSFORM,
            ComponentPosition::EntityOnly,
        );
        app.world_mut()
            .resource_mut::<SceneLoopSchedule>()
            .schedule
            .add_systems(process_transform_and_parent_updates.in_set(SceneLoopSets::UpdateWorld));
        app.add_systems(
            PostUpdate,
            (
                parent_position_sync::<AvatarAttachStage>,
                parent_position_sync::<SceneProxyStage>,
            )
                .in_set(PostUpdateSets::AttachSync),
        );

        // the same propagation systems as bevy's `TransformPropagate`, so each of the two runs
        // walks only the trees changed since the other
        app.add_systems(
            PostUpdate,
            propagate_transforms.in_set(PostUpdateSets::EarlyTransformPropagate),
        );
    }
}

pub(crate) fn process_transform_and_parent_updates(
    mut commands: Commands,
    mut scenes: Query<(
        Entity,
        &mut RendererSceneContext,
        &mut CrdtStateComponent<CrdtLWWState, DclTransformAndParent>,
        &DeletedSceneEntities,
    )>,
    primaries: PrimaryEntities,
    mut scene_entities: Query<(&mut Transform, &mut TargetParent), With<SceneEntity>>,
    // mut restricted_actions: EventWriter<RpcCall>,
) {
    for (root, mut scene_context, mut updates, deleted_entities) in scenes.iter_mut() {
        // avoid triggering change detection when there is nothing to do
        if updates.last_write.is_empty() && deleted_entities.0.is_empty() {
            continue;
        }

        // remove crdt state for dead entities
        for deleted in &deleted_entities.0 {
            updates.last_write.remove(deleted);
        }

        for (scene_entity, entry) in std::mem::take(&mut updates.last_write) {
            // (formerly synced the return-crdt timestamp from the staged entry here;
            // redundant now that receive's sync_lww_timestamps_from + force_update's
            // current-timestamp bump keep it correct, and harmful for engine-initiated
            // writes whose staged timestamp is a fresh low value)

            let (transform, new_target_parent) = if entry.is_some {
                match DclTransformAndParent::from_reader(&mut DclReader::new(&entry.data)) {
                    Ok(dcl_tp) => {
                        debug!(
                            "[{:?}] {} ({:?}) -> {:?}",
                            scene_entity,
                            std::any::type_name::<DclTransformAndParent>(),
                            entry.timestamp,
                            dcl_tp
                        );

                        let new_target_parent = match scene_context.bevy_entity(dcl_tp.parent()) {
                            Some(parent) => parent,
                            None => {
                                if scene_context.is_dead(dcl_tp.parent()) {
                                    // parented to an already dead entity -> parent to root
                                    debug!("set child of dead id {}", dcl_tp.parent());
                                    root
                                } else {
                                    debug!("set child of missing id {}", dcl_tp.parent());
                                    // we are parented to something that doesn't yet exist, create it here
                                    scene_context.spawn_bevy_entity(
                                        &mut commands,
                                        root,
                                        dcl_tp.parent(),
                                        &primaries,
                                    )
                                }
                            }
                        };

                        (dcl_tp.to_bevy_transform(), new_target_parent)
                    }
                    Err(e) => {
                        warn!(
                            "failed to deserialize {} from buffer: {:?}",
                            std::any::type_name::<DclTransformAndParent>(),
                            e
                        );
                        continue;
                    }
                }
            } else {
                (Transform::default(), root)
            };

            match scene_entity {
                SceneEntityId::PLAYER => {
                    // scenes just modify the player transform for fun, so we can't do this...

                    // restricted_actions.send(RpcCall::MovePlayer {
                    //     scene: root,
                    //     to: transform,
                    // });
                }
                // SceneEntityId::CAMERA => {
                // restricted_actions.send(RpcCall::MoveCamera {
                //     scene: root,
                //     to: transform.rotation,
                // });
                // }
                _ => {
                    // normal scene-space entity
                    let Some(entity) = scene_context.bevy_entity(scene_entity) else {
                        info!(
                            "skipping {} update for missing entity {:?}",
                            std::any::type_name::<DclTransformAndParent>(),
                            scene_entity
                        );
                        continue;
                    };

                    let Ok((mut target_transform, mut target_parent)) =
                        scene_entities.get_mut(entity)
                    else {
                        warn!("failed to find entity for transform update?!");
                        continue;
                    };
                    *target_transform = transform;
                    if new_target_parent != target_parent.0 {
                        // update the target
                        target_parent.0 = new_target_parent;
                        // mark the entity as needing hierarchy check
                        scene_context.unparented_entities.insert(entity);
                        // mark the scene so hierarchy checking is performed
                        scene_context.hierarchy_changed = true;
                    }
                }
            }
        }
    }

    for (root, mut scene, ..) in scenes.iter_mut() {
        if scene.hierarchy_changed {
            scene.hierarchy_changed = false;

            // hashmap for parent lookup to avoid reusing query
            let mut parents = HashMap::new();

            // entities that we know connect ultimately to the root
            let mut valid_entities: HashSet<_, FixedHasher> =
                HashSet::from_iter(std::iter::once(root));
            // entities that we know are part of a cycle (or lead to a cycle)
            let mut invalid_entities = HashSet::default();

            scene.unparented_entities.retain(|entity| {
                // entities in the current chain
                let mut checklist = HashSet::default();

                // walk until we reach a known valid/invalid entity or our starting point
                let mut pointer = *entity;
                while ![&valid_entities, &invalid_entities, &checklist]
                    .iter()
                    .any(|set| set.contains(&pointer))
                {
                    checklist.insert(pointer);
                    let parent = match parents.entry(pointer) {
                        Entry::Occupied(o) => o.into_mut(),
                        Entry::Vacant(v) => v.insert(
                            scene_entities
                                .get(pointer)
                                .map(|(_, target_parent)| target_parent.0)
                                .unwrap_or(root),
                        ),
                    };
                    pointer = *parent;
                }

                if valid_entities.contains(&pointer) {
                    debug!(
                        "{:?}: valid, setting parent to {:?}",
                        entity, parents[entity]
                    );
                    // this entity (and all checked entities) link to the root
                    // apply parenting
                    commands
                        .entity(*entity)
                        .try_insert(ChildOf(parents[entity]));
                    //  record validity of the chain
                    valid_entities.extend(checklist);
                    // remove from the unparented list
                    false
                } else {
                    debug!("{:?}: not valid, setting parent to {:?}", entity, root);
                    // this entity (and all checked entities) end in a cycle
                    // parent to the root
                    commands.entity(*entity).try_insert(ChildOf(root));
                    // mark as invalid
                    invalid_entities.extend(checklist);
                    // keep the entity in the unparented list to recheck at the next hierarchy update
                    true
                }
            });
        }
    }
}

// sync an entity's transform with a given target, without blowing the native
// hierarchy so we still catch it when we despawn the scene, etc.
// since this runs before global hierarchy update we calculate the full target
// transform by walking up the tree of local transforms. this will be slow so
// should only be used with shallow entities ... hands are not very shallow
// so TODO we might want to fully replace the hierarchy propagation at some point.
// also this will lag if the parent of the syncee is moving so they should
// be parented to the scene root generally.
#[derive(Component)]
pub struct ParentPositionSync<T: ParentPositionSyncStage> {
    pub sync_to: Entity,
    /// when set, the synced transform is also written back to the owning
    /// scene's crdt, relative to this entity (normally the attached player's
    /// root). unity semantics, which the sdk world-transform helpers build on:
    /// rotation is made relative to the target, translation is the unrotated
    /// world-axis delta from the target.
    pub translation_target: Option<Entity>,
    _p: PhantomData<fn() -> T>,
}

impl<T: ParentPositionSyncStage> ParentPositionSync<T> {
    pub fn new(sync_to: Entity) -> Self {
        Self {
            sync_to,
            translation_target: None,
            _p: Default::default(),
        }
    }

    pub fn new_with_scene_writeback(sync_to: Entity, translation_target: Entity) -> Self {
        Self {
            sync_to,
            translation_target: Some(translation_target),
            _p: Default::default(),
        }
    }
}

pub trait ParentPositionSyncStage: 'static {}

pub struct AvatarAttachStage;
impl ParentPositionSyncStage for AvatarAttachStage {}

pub struct SceneProxyStage;
impl ParentPositionSyncStage for SceneProxyStage {}

/// The frames a scene's own-area exemption outlasts the areas, see `parent_position_sync`.
const EXEMPTION_HOLD_FRAMES: u8 = 2;

pub(crate) fn parent_position_sync<T: ParentPositionSyncStage>(
    mut commands: Commands,
    syncees: Query<(
        Entity,
        &ParentPositionSync<T>,
        &ChildOf,
        Option<&VisibilityComponent>,
        Option<&SceneEntity>,
        Option<&Propagate<AncestorVisibility>>,
    )>,
    globals: Query<&GlobalTransform>,
    gt_helper: TransformHelperPub,
    inherited_visibility: Query<&InheritedVisibility>,
    visibilities: Query<&Visibility>,
    hidden_by_areas: AvatarHiddenByAreas,
    mut contexts: Query<&mut RendererSceneContext>,
    mut buf: Local<Vec<u8>>,
    mut exemptions: Local<HashMap<Entity, u8>>,
) {
    let previous_exemptions = std::mem::take(&mut *exemptions);
    for (
        ent,
        sync,
        parent,
        maybe_explicit_visibility,
        maybe_scene_entity,
        maybe_visibility_source,
    ) in syncees.iter()
    {
        let Ok(parent_transform) = globals.get(parent.parent()) else {
            continue;
        };

        let Ok(gt) = gt_helper.compute_global_transform(sync.sync_to, None) else {
            continue;
        };

        let transform = gt.reparented_to(parent_transform);

        // write the synced transform back to the owning scene, so it can read
        // the anchor pose. the value is relative to the translation target
        // (the attached player's root), matching unity and the sdk
        // world-transform helpers which compose
        // `player transform * entity transform` for entities with
        // AvatarAttach: rotation is made relative to the target, but the
        // translation delta is deliberately NOT rotated into the target's
        // frame - that's what unity writes, and scenes in the wild correct
        // for exactly that. scale and the declared parent are passed through
        // unchanged, taken from the scene's own last write rather than the
        // bevy transform so the scene reads back exactly what it set.
        if let (Some(target), Some(scene_entity)) = (sync.translation_target, maybe_scene_entity) {
            if let (Ok(target_gt), Ok(mut context)) = (
                gt_helper.compute_global_transform(target, None),
                contexts.get_mut(scene_entity.root),
            ) {
                let (_, anchor_rotation, anchor_translation) = gt.to_scale_rotation_translation();
                let (_, target_rotation, target_translation) =
                    target_gt.to_scale_rotation_translation();

                let (parent_id, scale) = context
                    .crdt_store
                    .get(
                        SceneComponentId::TRANSFORM,
                        CrdtType::LWW_ENT,
                        scene_entity.id,
                    )
                    .and_then(|data| {
                        DclTransformAndParent::from_reader(&mut DclReader::new(data)).ok()
                    })
                    .map(|t| (t.parent, t.scale))
                    .unwrap_or((SceneEntityId::ROOT, Vec3::ONE));

                let dcl_transform = DclTransformAndParent::from_bevy_transform_and_parent(
                    &Transform {
                        translation: anchor_translation - target_translation,
                        rotation: target_rotation.inverse() * anchor_rotation,
                        scale,
                    },
                    parent_id,
                );

                buf.clear();
                DclWriter::new(&mut buf).write(&dcl_transform);
                context.crdt_store.update_if_different(
                    SceneComponentId::TRANSFORM,
                    CrdtType::LWW_ENT,
                    scene_entity.id,
                    Some(&mut DclReader::new(&buf)),
                );
            }
        }
        let maybe_override_visibility = if maybe_explicit_visibility.is_some() {
            None
        } else {
            // a scene's own avatar modifier areas do not hide what it attaches to the avatar,
            // unless the anchor is hidden itself, as a hidden nametag is
            let player = sync.translation_target.unwrap_or(sync.sync_to);
            let anchor_hidden = sync.sync_to != player
                && visibilities
                    .get(sync.sync_to)
                    .is_ok_and(|visibility| *visibility == Visibility::Hidden);
            let own_areas_only = !anchor_hidden
                && maybe_scene_entity.is_some_and(|scene_entity| {
                    hidden_by_areas.by_scene_areas_only(player, scene_entity.root)
                });
            // the sync reads the avatar's visibility from the previous frame, and the local
            // player's visibility system runs unordered with the areas: the avatar shows up to
            // two frames after its last area ends, so the exemption holds that long
            let exempt = if own_areas_only {
                exemptions.insert(ent, EXEMPTION_HOLD_FRAMES);
                true
            } else if let Some(&frames) = previous_exemptions.get(&ent) {
                if frames > 1 {
                    exemptions.insert(ent, frames - 1);
                }
                true
            } else {
                false
            };
            let shown = exempt || inherited_visibility.get(sync.sync_to).unwrap().get();

            Some(match shown {
                true => Visibility::Visible,
                false => Visibility::Hidden,
            })
        };

        // scene descendants without their own VisibilityComponent follow the sync target, not
        // the scene root
        if let Some(override_visibility) = maybe_override_visibility {
            let source = Propagate(AncestorVisibility(override_visibility));
            if maybe_visibility_source != Some(&source) {
                commands.entity(ent).try_insert(source);
            }
        }

        commands
            .entity(ent)
            .modify_component(move |t: &mut Transform| *t = transform.with_scale(t.scale))
            .modify_component(move |v: &mut Visibility| {
                if let Some(override_visibility) = maybe_override_visibility {
                    *v = override_visibility;
                }
            });
    }
}

/// System parameter for computing up-to-date [`GlobalTransform`]s.
///
/// Computing an entity's [`GlobalTransform`] can be expensive so it is recommended
/// you use the [`GlobalTransform`] component stored on the entity, unless you need
/// a [`GlobalTransform`] that reflects the changes made to any [`Transform`]s since
/// the last time the transform propagation systems ran.
#[derive(SystemParam)]
pub struct TransformHelperPub<'w, 's> {
    pub parent_query: Query<'w, 's, &'static ChildOf>,
    pub transform_query: Query<'w, 's, &'static Transform>,
}

impl TransformHelperPub<'_, '_> {
    /// Computes the [`GlobalTransform`] of the given entity from the [`Transform`] component on it and its ancestors.
    pub fn compute_global_transform(
        &self,
        entity: Entity,
        up_to: Option<Entity>,
    ) -> Result<GlobalTransform, anyhow::Error> {
        if up_to == Some(entity) {
            return Ok(GlobalTransform::IDENTITY);
        }

        let transform = self.transform_query.get(entity)?;

        let mut global_transform = GlobalTransform::from(*transform);

        for entity in self.parent_query.iter_ancestors(entity) {
            if Some(entity) == up_to {
                return Ok(global_transform);
            }

            let transform = self.transform_query.get(entity)?;
            global_transform = *transform * global_transform;
        }

        Ok(global_transform)
    }

    pub fn compute_global_transform_with_overrides(
        &self,
        entity: Entity,
        up_to: Option<Entity>,
        overrides: &HashMap<Entity, Transform>,
    ) -> Result<GlobalTransform, anyhow::Error> {
        if up_to == Some(entity) {
            return Ok(GlobalTransform::IDENTITY);
        }

        let transform = overrides
            .get(&entity)
            .unwrap_or(self.transform_query.get(entity)?);

        let mut global_transform = GlobalTransform::from(*transform);

        for entity in self.parent_query.iter_ancestors(entity) {
            if Some(entity) == up_to {
                return Ok(global_transform);
            }

            let transform = overrides
                .get(&entity)
                .unwrap_or(self.transform_query.get(entity)?);
            global_transform = *transform * global_transform;
        }

        Ok(global_transform)
    }

    /// Composes the [`Transform`]s of the given entity and its ancestors, for values reported
    /// back to a scene. Rotation comes from the sanitised chain (what the [`GlobalTransform`]
    /// carries); scale and translation are measured on the raw chain, so a zero scale anywhere
    /// above reads back as the exact zero the scene or gltf wrote, on the axis it collapses,
    /// rather than the epsilon bevy substitutes.
    pub fn compute_relative_transform(
        &self,
        entity: Entity,
        up_to: Option<Entity>,
        overrides: Option<&HashMap<Entity, Transform>>,
        mut ancestors: Option<&mut Vec<Entity>>,
    ) -> Result<Transform, anyhow::Error> {
        let local = |entity: Entity| -> Result<Transform, anyhow::Error> {
            match overrides.and_then(|overrides| overrides.get(&entity)) {
                Some(transform) => Ok(*transform),
                None => Ok(*self.transform_query.get(entity)?),
            }
        };

        if up_to == Some(entity) {
            return Ok(Transform::IDENTITY);
        }

        let first = local(entity)?;
        let mut raw = first.compute_affine();
        let mut sanitised = GlobalTransform::from(first);

        for entity in self.parent_query.iter_ancestors(entity) {
            if Some(entity) == up_to {
                break;
            }

            let transform = local(entity)?;
            raw = transform.compute_affine() * raw;
            sanitised = transform * sanitised;
            if let Some(ancestors) = ancestors.as_deref_mut() {
                ancestors.push(entity);
            }
        }

        let mut transform = sanitised.compute_transform();
        let raw_scale = Vec3::new(
            raw.matrix3.x_axis.length(),
            raw.matrix3.y_axis.length(),
            raw.matrix3.z_axis.length(),
        );
        let raw_translation = Vec3::from(raw.translation);
        if raw_scale.is_finite() && raw_translation.is_finite() {
            transform.scale = raw_scale.copysign(transform.scale);
            transform.translation = raw_translation;
        }

        Ok(transform)
    }
}

#[cfg(test)]
mod tests {
    use bevy::render::view::VisibilityPlugin;
    use common::structs::PlayerModifiers;
    use dcl_component::proto_components::sdk::components::PbVisibilityComponent;
    use dcl_types::SceneId;

    use super::*;
    use crate::update_world::{visibility::VisibilityComponentPlugin, CrdtExtractors};

    /// An avatar, and a scene whose PLAYER proxy and one attachment follow it, each with a scene
    /// child of its own.
    struct Scene {
        root: Entity,
        avatar: Entity,
        attach_point: Entity,
        proxy: Entity,
        attachment: Entity,
        proxy_child: Entity,
        attachment_child: Entity,
    }

    fn app() -> (App, Scene) {
        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            AssetPlugin::default(),
            TransformPlugin,
            VisibilityPlugin,
        ))
        .init_asset::<Mesh>()
        .init_resource::<CrdtExtractors>()
        .init_resource::<SceneLoopSchedule>()
        .add_plugins((
            TransformAndParentPlugin,
            VisibilityComponentPlugin {
                setup_crdt_lww: false,
            },
        ));

        let world = app.world_mut();
        let avatar = world
            .spawn((Transform::default(), Visibility::Visible))
            .id();
        let attach_point = world
            .spawn((Transform::default(), Visibility::Inherited, ChildOf(avatar)))
            .id();

        let root = world.spawn(Transform::default()).id();
        world.entity_mut(root).insert((
            SceneEntity {
                root,
                scene_id: SceneId(root),
                id: SceneEntityId::ROOT,
            },
            VisibilityComponent(PbVisibilityComponent {
                visible: Some(true),
                propagate_to_children: Some(true),
            }),
        ));
        let proxy = spawn_scene_entity(world, root, SceneEntityId::PLAYER, root);
        world
            .entity_mut(proxy)
            .insert(ParentPositionSync::<SceneProxyStage>::new(avatar));
        let attachment = spawn_scene_entity(world, root, SceneEntityId::new(512, 0), root);
        world.entity_mut(attachment).insert(
            ParentPositionSync::<AvatarAttachStage>::new_with_scene_writeback(attach_point, avatar),
        );
        let proxy_child = spawn_scene_entity(world, root, SceneEntityId::new(513, 0), proxy);
        let attachment_child =
            spawn_scene_entity(world, root, SceneEntityId::new(514, 0), attachment);

        let scene = Scene {
            root,
            avatar,
            attach_point,
            proxy,
            attachment,
            proxy_child,
            attachment_child,
        };
        settle(&mut app);
        (app, scene)
    }

    fn spawn_scene_entity(
        world: &mut World,
        root: Entity,
        id: SceneEntityId,
        parent: Entity,
    ) -> Entity {
        world
            .spawn((
                Transform::default(),
                Visibility::default(),
                SceneEntity {
                    root,
                    scene_id: SceneId(root),
                    id,
                },
                ChildOf(parent),
            ))
            .id()
    }

    fn settle(app: &mut App) {
        for _ in 0..5 {
            app.update();
        }
    }

    fn shown(app: &App, entity: Entity) -> bool {
        app.world()
            .get::<InheritedVisibility>(entity)
            .unwrap()
            .get()
    }

    fn set_avatar(app: &mut App, scene: &Scene, visibility: Visibility) {
        app.world_mut().entity_mut(scene.avatar).insert(visibility);
        settle(app);
    }

    #[test]
    fn scene_children_of_synced_entities_hide_and_show_with_the_avatar() {
        let (mut app, scene) = app();
        assert!(shown(&app, scene.proxy_child));
        assert!(shown(&app, scene.attachment_child));

        set_avatar(&mut app, &scene, Visibility::Hidden);
        assert!(!shown(&app, scene.proxy));
        assert!(!shown(&app, scene.proxy_child));
        assert!(!shown(&app, scene.attachment));
        assert!(!shown(&app, scene.attachment_child));

        set_avatar(&mut app, &scene, Visibility::Visible);
        assert!(shown(&app, scene.proxy_child));
        assert!(shown(&app, scene.attachment_child));
    }

    /// Runs one frame and returns whether the synced entities show, then whether their scene
    /// children do.
    fn update_once(app: &mut App, scene: &Scene) -> (bool, bool) {
        app.update();
        let synced = shown(app, scene.proxy);
        let children = shown(app, scene.proxy_child);
        assert_eq!(shown(app, scene.attachment), synced);
        assert_eq!(shown(app, scene.attachment_child), children);
        (synced, children)
    }

    #[test]
    fn scene_children_follow_a_synced_entity_one_frame_later() {
        let (mut app, scene) = app();

        // the sync in `PostUpdate` reads the avatar's visibility from the previous frame, and
        // passes it to the children through the propagation in the next frame's `Update`
        app.world_mut()
            .entity_mut(scene.avatar)
            .insert(Visibility::Hidden);
        assert_eq!(update_once(&mut app, &scene), (true, true));
        assert_eq!(update_once(&mut app, &scene), (false, true));
        assert_eq!(update_once(&mut app, &scene), (false, false));

        app.world_mut()
            .entity_mut(scene.avatar)
            .insert(Visibility::Visible);
        assert_eq!(update_once(&mut app, &scene), (false, false));
        assert_eq!(update_once(&mut app, &scene), (true, false));
        assert_eq!(update_once(&mut app, &scene), (true, true));
    }

    /// Hides the avatar by the avatar modifier areas of `area_scenes` alone.
    fn hide_by_areas_of(app: &mut App, scene: &Scene, area_scenes: &[Entity]) {
        app.world_mut().entity_mut(scene.avatar).insert((
            PlayerModifiers {
                hide: true,
                hide_avatar_scenes: area_scenes.to_vec(),
                ..Default::default()
            },
            Visibility::Hidden,
        ));
        settle(app);
    }

    fn assert_attachments_shown(app: &App, scene: &Scene) {
        assert!(shown(app, scene.proxy));
        assert!(shown(app, scene.proxy_child));
        assert!(shown(app, scene.attachment));
        assert!(shown(app, scene.attachment_child));
    }

    fn assert_attachments_hidden(app: &App, scene: &Scene) {
        assert!(!shown(app, scene.proxy));
        assert!(!shown(app, scene.proxy_child));
        assert!(!shown(app, scene.attachment));
        assert!(!shown(app, scene.attachment_child));
    }

    #[test]
    fn a_scene_keeps_its_attachments_shown_through_its_own_hiding_area_only() {
        let (mut app, scene) = app();
        hide_by_areas_of(&mut app, &scene, &[scene.root]);
        assert!(!shown(&app, scene.avatar));
        assert!(shown(&app, scene.proxy));
        assert!(shown(&app, scene.proxy_child));
        assert!(shown(&app, scene.attachment));
        assert!(shown(&app, scene.attachment_child));

        // the avatar shows a frame after leaving the area: its attachments never blink
        app.world_mut()
            .entity_mut(scene.avatar)
            .insert((PlayerModifiers::default(), Visibility::Visible));
        for _ in 0..3 {
            app.update();
            assert!(shown(&app, scene.proxy_child));
            assert!(shown(&app, scene.attachment_child));
        }

        let other_scene = app.world_mut().spawn_empty().id();
        hide_by_areas_of(&mut app, &scene, &[other_scene]);
        assert_attachments_hidden(&app, &scene);

        // its own area and another scene's at once: the other scene's hides them
        hide_by_areas_of(&mut app, &scene, &[scene.root]);
        assert_attachments_shown(&app, &scene);
        hide_by_areas_of(&mut app, &scene, &[scene.root, other_scene]);
        assert_attachments_hidden(&app, &scene);
    }

    #[test]
    fn attachments_stay_shown_until_the_avatar_shows_two_frames_after_its_own_area() {
        let (mut app, scene) = app();
        hide_by_areas_of(&mut app, &scene, &[scene.root]);

        // the area ends a frame before the local player's visibility system shows the avatar,
        // and the sync reads that a frame later still
        app.world_mut()
            .entity_mut(scene.avatar)
            .insert(PlayerModifiers::default());
        app.update();
        assert_attachments_shown(&app, &scene);
        app.world_mut()
            .entity_mut(scene.avatar)
            .insert(Visibility::Visible);
        for _ in 0..4 {
            app.update();
            assert_attachments_shown(&app, &scene);
        }
    }

    #[test]
    fn an_attachment_on_a_hidden_anchor_hides_in_its_own_scenes_area() {
        let (mut app, scene) = app();
        // the anchor hidden itself, as a nametag area hides the nametag anchor
        app.world_mut()
            .entity_mut(scene.attach_point)
            .insert(Visibility::Hidden);
        hide_by_areas_of(&mut app, &scene, &[scene.root]);

        assert!(shown(&app, scene.proxy));
        assert!(shown(&app, scene.proxy_child));
        assert!(!shown(&app, scene.attachment));
        assert!(!shown(&app, scene.attachment_child));
    }

    #[test]
    fn scene_children_of_a_detached_entity_follow_the_scene_root_again() {
        let (mut app, scene) = app();
        set_avatar(&mut app, &scene, Visibility::Hidden);
        assert!(!shown(&app, scene.attachment_child));

        app.world_mut()
            .entity_mut(scene.attachment)
            .remove::<ParentPositionSync<AvatarAttachStage>>();
        settle(&mut app);

        assert!(shown(&app, scene.attachment));
        assert!(shown(&app, scene.attachment_child));
        assert!(!shown(&app, scene.proxy_child));
    }

    #[test]
    fn a_non_propagating_visibility_component_hands_the_children_back_to_the_scene_root() {
        let (mut app, scene) = app();
        set_avatar(&mut app, &scene, Visibility::Hidden);
        assert!(!shown(&app, scene.attachment_child));

        app.world_mut()
            .entity_mut(scene.attachment)
            .insert(VisibilityComponent(PbVisibilityComponent {
                visible: Some(false),
                propagate_to_children: Some(false),
            }));
        // the component hands them back as it arrives, so the scene root's value reaches them in
        // the next frame's propagation
        app.update();
        assert!(!shown(&app, scene.attachment));
        assert!(shown(&app, scene.attachment_child));

        settle(&mut app);
        assert!(!shown(&app, scene.attachment));
        assert!(shown(&app, scene.attachment_child));
    }
}
