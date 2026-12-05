use bevy::{platform::collections::HashMap, prelude::*};

use common::{
    dynamics::{PLAYER_COLLIDER_HEIGHT, PLAYER_COLLIDER_RADIUS},
    sets::SceneSets,
    structs::{
        ActiveAvatarArea, AttachPoints, AvatarControl, PermissionState, PlayerAddress,
        PlayerModifiers, PrimaryPlayerRes, PrimaryUser,
    },
};
use comms::{global_crdt::ForeignPlayer, BlockedOrBanned, Transport};
use dcl_component::{
    proto_components::sdk::components::{
        pb_input_modifier, AvatarControlType, AvatarModifierType, PbAvatarModifierArea,
        PbInputModifier,
    },
    SceneComponentId, SceneEntityId,
};
use dcl_types::interface::ComponentPosition;

use crate::{
    initialize_scene::{NoParcelScene, ScenePointers},
    permissions::Permission,
    renderer_context::RendererSceneContext,
    vec3_to_parcel, ContainingScene, SceneEntity,
};

use super::AddCrdtInterfaceExt;

pub struct AvatarModifierAreaPlugin;

#[derive(Component, Debug)]
pub struct AvatarModifierArea(pub PbAvatarModifierArea);

impl From<PbAvatarModifierArea> for AvatarModifierArea {
    fn from(value: PbAvatarModifierArea) -> Self {
        Self(value)
    }
}

#[derive(Component, Debug, Clone, Default)]
pub struct InputModifier(pub Option<PbInputModifier>);

impl From<PbInputModifier> for InputModifier {
    fn from(value: PbInputModifier) -> Self {
        Self(Some(value))
    }
}

impl Plugin for AvatarModifierAreaPlugin {
    fn build(&self, app: &mut App) {
        app.add_crdt_lww_component::<PbAvatarModifierArea, AvatarModifierArea>(
            SceneComponentId::AVATAR_MODIFIER_AREA,
            ComponentPosition::Any,
        );

        app.add_crdt_lww_component::<PbInputModifier, InputModifier>(
            SceneComponentId::INPUT_MODIFIER,
            ComponentPosition::EntityOnly,
        );

        app.add_systems(
            Update,
            (
                update_avatar_modifier_area,
                manage_foreign_player_visibility,
            )
                .chain()
                .in_set(SceneSets::PostLoop),
        );

        app.add_observer(hide_nametag);
        app.add_observer(show_nametag);
    }
}

/// On a player whose nametag a scene's modifier area hides.
#[derive(Component)]
pub struct HiddenNametag;

const AREA_HAS_EXCLUDES: u8 = 1 << 0;
const AREA_HAS_MODIFIERS: u8 = 1 << 1;
const AREA_HIDE_AVATARS: u8 = 1 << 2;
const AREA_DISABLE_PASSPORTS: u8 = 1 << 3;
const AREA_HIDE_NAMETAGS: u8 = 1 << 4;
const AREA_HAS_MOVEMENT: u8 = 1 << 5;
const AREA_HAS_INPUT_MODIFIER: u8 = 1 << 6;

type AreaQuery<'w, 's> = Query<
    'w,
    's,
    (
        Entity,
        &'static SceneEntity,
        Option<&'static AvatarModifierArea>,
        Option<&'static InputModifier>,
        &'static GlobalTransform,
    ),
    Or<(With<AvatarModifierArea>, With<InputModifier>)>,
>;

struct PrecomputedArea {
    entity: Entity,
    scene_root: Entity,
    inv_rotation: Quat,
    translation: Vec3,
    half_extents: Vec3,
    flags: u8,
}

#[derive(Default)]
pub(crate) struct AreaScratch {
    precomputed: Vec<PrecomputedArea>,
    pre_matched: Vec<bool>,
    next_pre_idx: Vec<Option<u32>>,
    next: PlayerModifiers,
}

#[cold]
#[inline(never)]
fn is_player_excluded(
    area_entity: Entity,
    maybe_address: Option<&PlayerAddress>,
    player_id: &mut Option<String>,
    areas: &AreaQuery<'_, '_>,
) -> bool {
    let id = player_id.get_or_insert_with(|| {
        format!(
            "{:#x}",
            maybe_address.map(|address| address.0).unwrap_or_default()
        )
    });
    matches!(
        areas.get(area_entity),
        Ok((_, _, Some(area), _, _)) if area.0.exclude_ids.contains(id)
    )
}

impl PrecomputedArea {
    #[inline]
    fn contains(
        &self,
        player_position: Vec3,
        maybe_address: Option<&PlayerAddress>,
        player_id: &mut Option<String>,
        areas: &AreaQuery<'_, '_>,
    ) -> bool {
        let player_relative_position = self.inv_rotation * (player_position - self.translation);
        if player_relative_position.clamp(-self.half_extents, self.half_extents)
            != player_relative_position
        {
            return false;
        }
        if (self.flags & AREA_HAS_EXCLUDES) != 0
            && is_player_excluded(self.entity, maybe_address, player_id, areas)
        {
            return false;
        }
        true
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn update_avatar_modifier_area(
    mut commands: Commands,
    mut players: Query<
        (
            Entity,
            &GlobalTransform,
            Option<&ForeignPlayer>,
            Option<&PlayerAddress>,
            Option<&mut PlayerModifiers>,
            Has<HiddenNametag>,
        ),
        Or<(With<PrimaryUser>, With<ForeignPlayer>)>,
    >,
    containing_scene: ContainingScene,
    player_res: Res<PrimaryPlayerRes>,
    areas: AreaQuery<'_, '_>,
    mut perms: Permission<Entity>,
    mut active_hide_areas: Local<HashMap<Entity, PermissionState>>,
    mut scratch: Local<AreaScratch>,
    contexts: Query<&RendererSceneContext>,
    input_modifiers: Query<&InputModifier>,
    bans: comms::SceneBanGate,
    pointers: Res<ScenePointers>,
) {
    let scenes = containing_scene.get_area(player_res.0, PLAYER_COLLIDER_RADIUS);
    // no scene or world refusal is retained, the usual case: no parcel is looked up below
    let any_refusal = bans.any_retained();
    let has_input_modifiers = !input_modifiers.is_empty();

    let AreaScratch {
        precomputed,
        pre_matched,
        next_pre_idx,
        next,
    } = &mut *scratch;

    // Precompute active scene areas once per frame into a reusable scratch buffer rather than
    // decomposing transforms per player or allocating a fresh Vec each frame.
    precomputed.clear();
    if !scenes.is_empty() {
        let collider_margin = Vec3::new(
            PLAYER_COLLIDER_RADIUS,
            PLAYER_COLLIDER_HEIGHT,
            PLAYER_COLLIDER_RADIUS,
        );
        for (ent, scene_ent, maybe_area, maybe_modifier, transform) in areas.iter() {
            let Some(area) = maybe_area else {
                continue;
            };
            if !scenes.contains(&scene_ent.root) {
                continue;
            }
            let (_, rotation, translation) = transform.to_scale_rotation_translation();
            let half_extents = area.0.area.unwrap_or_default().abs_vec_to_vec3() * 0.5
                + if area.0.use_collider_range.unwrap_or(true) {
                    collider_margin
                } else {
                    Vec3::ZERO
                };
            let mut flags = 0u8;
            if !area.0.exclude_ids.is_empty() {
                flags |= AREA_HAS_EXCLUDES;
            }
            if !area.0.modifiers.is_empty() {
                flags |= AREA_HAS_MODIFIERS;
                for &m in &area.0.modifiers {
                    if m == AvatarModifierType::AmtHideAvatars as i32 {
                        flags |= AREA_HIDE_AVATARS;
                    } else if m == AvatarModifierType::AmtDisablePassports as i32 {
                        flags |= AREA_DISABLE_PASSPORTS;
                    } else if m == AvatarModifierType::AmtHideNametags as i32 {
                        flags |= AREA_HIDE_NAMETAGS;
                    }
                }
            }
            if area.0.movement_settings.is_some() {
                flags |= AREA_HAS_MOVEMENT;
            }
            if maybe_modifier.is_some() {
                flags |= AREA_HAS_INPUT_MODIFIER;
            }
            precomputed.push(PrecomputedArea {
                entity: ent,
                scene_root: scene_ent.root,
                inv_rotation: rotation.inverse(),
                translation,
                half_extents,
                flags,
            });
        }
    }

    // for every player
    for (player, gt, maybe_foreign, maybe_address, maybe_modifiers, has_hidden_nametag) in
        players.iter_mut()
    {
        let Some(mut modifiers) = maybe_modifiers else {
            commands
                .entity(player)
                .try_insert(PlayerModifiers::default());
            continue;
        };

        let player_position = gt.translation();

        // A scene that refuses the local player as banned is unloaded for them, and the remote
        // players standing on its parcels are hidden with the place: they reach this client
        // through the island, not through the scene room that refused it, so nothing else would
        // hide them. Only the avatar and what shows over it go; their Nearby chat still arrives.
        next.reset_preserving_capacity();
        next_pre_idx.clear();
        next.hide = maybe_foreign.is_some()
            && any_refusal
            && pointers.admitted_hash(vec3_to_parcel(player_position), &bans)
                == Err(NoParcelScene::Refused);

        let mut player_id: Option<String> = None;
        let mut needs_hidden_nametag = false;

        // Retain still-valid existing areas in their original order, dropping destroyed or exited
        // ones, then append newly entered areas in `areas` iteration order.
        if modifiers.areas.is_empty() {
            for (idx, pre) in precomputed.iter().enumerate() {
                if pre.contains(player_position, maybe_address, &mut player_id, &areas) {
                    next.areas.push(ActiveAvatarArea {
                        entity: pre.entity,
                        allow_locomotion: PermissionState::NotRequested,
                    });
                    next_pre_idx.push(Some(idx as u32));
                }
            }
        } else {
            pre_matched.clear();
            pre_matched.resize(precomputed.len(), false);

            for (i, active) in modifiers.areas.iter().enumerate() {
                let pre_idx = if precomputed
                    .get(i)
                    .is_some_and(|p| p.entity == active.entity)
                {
                    Some(i)
                } else {
                    precomputed.iter().position(|p| p.entity == active.entity)
                };
                if let Some(idx) = pre_idx {
                    pre_matched[idx] = true;
                    if precomputed[idx].contains(
                        player_position,
                        maybe_address,
                        &mut player_id,
                        &areas,
                    ) {
                        next.areas.push(active.clone());
                        next_pre_idx.push(Some(idx as u32));
                    }
                } else if areas
                    .get(active.entity)
                    .is_ok_and(|(_, _, maybe_area, _, _)| maybe_area.is_none())
                {
                    // Pure InputModifier entity (no AvatarModifierArea): keep while alive.
                    next.areas.push(active.clone());
                    next_pre_idx.push(None);
                }
            }

            for (idx, pre) in precomputed.iter().enumerate() {
                if pre_matched[idx] {
                    continue;
                }
                if pre.contains(player_position, maybe_address, &mut player_id, &areas) {
                    next.areas.push(ActiveAvatarArea {
                        entity: pre.entity,
                        allow_locomotion: PermissionState::NotRequested,
                    });
                    next_pre_idx.push(Some(idx as u32));
                }
            }
        }

        // lastly add input modifier
        if maybe_foreign.is_none() && has_input_modifiers {
            let input_modifier = scenes
                .iter()
                .flat_map(|scene| {
                    let Ok(ctx) = contexts.get(*scene) else {
                        return None;
                    };

                    ctx.bevy_entity(SceneEntityId::PLAYER).filter(|player_ent| {
                        input_modifiers.get(*player_ent).is_ok() && areas.get(*player_ent).is_ok()
                    })
                })
                .next();

            let modifier_present = input_modifier.as_ref().is_some_and(|ent| {
                next.areas
                    .iter()
                    .any(|ActiveAvatarArea { entity, .. }| ent == entity)
            });

            if !modifier_present {
                if let Some(e) = input_modifier {
                    next.areas.push(ActiveAvatarArea {
                        entity: e,
                        allow_locomotion: PermissionState::NotRequested,
                    });
                    next_pre_idx.push(None);
                }
            }
        }

        // for each modifier area the player is within (starting from oldest)
        for (active_area, &maybe_pre_idx) in next.areas.iter_mut().zip(next_pre_idx.iter()) {
            if let Some(pre_idx) = maybe_pre_idx {
                let pre = &precomputed[pre_idx as usize];
                if (pre.flags & AREA_HAS_MODIFIERS) != 0 {
                    let permit = match active_hide_areas
                        .get(&pre.scene_root)
                        .unwrap_or(&PermissionState::NotRequested)
                    {
                        PermissionState::Resolved(true) => true,
                        PermissionState::NotRequested => {
                            perms.check(
                                common::structs::PermissionType::HideAvatarsNametags,
                                pre.scene_root,
                                pre.scene_root,
                                None,
                                true,
                            );
                            active_hide_areas.insert(pre.scene_root, PermissionState::Pending);
                            false
                        }
                        _ => false,
                    };

                    if permit {
                        let hide_avatars = (pre.flags & AREA_HIDE_AVATARS) != 0;
                        let disable_passports = (pre.flags & AREA_DISABLE_PASSPORTS) != 0;
                        let hide_nametags = (pre.flags & AREA_HIDE_NAMETAGS) != 0;
                        if (hide_avatars || disable_passports || hide_nametags)
                            && maybe_foreign.is_none()
                            && !next.hide_scenes.contains(&pre.scene_root)
                        {
                            next.hide_scenes.push(pre.scene_root);
                        }
                        next.hide |= hide_avatars;
                        next.hide_profile |= disable_passports;
                        needs_hidden_nametag |= hide_nametags;
                    }
                }

                if (pre.flags & (AREA_HAS_MOVEMENT | AREA_HAS_INPUT_MODIFIER)) == 0 {
                    continue;
                }
            }

            let Ok((_, scene_ent, maybe_area, maybe_modifier, _)) = areas.get(active_area.entity)
            else {
                continue;
            };

            if maybe_pre_idx.is_none()
                && maybe_area.is_some_and(|area| !area.0.modifiers.is_empty())
            {
                let area = maybe_area.unwrap();
                let permit = match active_hide_areas
                    .get(&scene_ent.root)
                    .unwrap_or(&PermissionState::NotRequested)
                {
                    PermissionState::Resolved(true) => true,
                    PermissionState::NotRequested => {
                        perms.check(
                            common::structs::PermissionType::HideAvatarsNametags,
                            scene_ent.root,
                            scene_ent.root,
                            None,
                            true,
                        );
                        active_hide_areas.insert(scene_ent.root, PermissionState::Pending);
                        false
                    }
                    _ => false,
                };

                if permit {
                    // apply modifiers
                    let acts = [
                        AvatarModifierType::AmtHideAvatars,
                        AvatarModifierType::AmtDisablePassports,
                        AvatarModifierType::AmtHideNametags,
                    ]
                    .iter()
                    .any(|modifier| area.0.modifiers.contains(&(*modifier as i32)));
                    if acts
                        && maybe_foreign.is_none()
                        && !next.hide_scenes.contains(&scene_ent.root)
                    {
                        next.hide_scenes.push(scene_ent.root);
                    }
                    next.hide |= area
                        .0
                        .modifiers
                        .contains(&(AvatarModifierType::AmtHideAvatars as i32));
                    next.hide_profile |= area
                        .0
                        .modifiers
                        .contains(&(AvatarModifierType::AmtDisablePassports as i32));
                    needs_hidden_nametag |= area
                        .0
                        .modifiers
                        .contains(&(AvatarModifierType::AmtHideNametags as i32));
                }
            }

            if let Some(movement) = maybe_area.and_then(|area| area.0.movement_settings.as_ref()) {
                let permit = maybe_foreign.is_some()
                    || match active_area.allow_locomotion {
                        PermissionState::Resolved(true) => true,
                        PermissionState::NotRequested => {
                            perms.check(
                                common::structs::PermissionType::SetLocomotion,
                                scene_ent.root,
                                active_area.entity,
                                None,
                                false,
                            );
                            active_area.allow_locomotion = PermissionState::Pending;
                            false
                        }
                        _ => false,
                    };

                if permit {
                    // listed only while it changes something: an area with nothing set does not
                    let changes = movement.control_mode.is_some()
                        || movement.run_speed.is_some()
                        || movement.friction.is_some()
                        || movement.gravity.is_some()
                        || movement.jump_height.is_some()
                        || movement.max_fall_speed.is_some()
                        || movement.turn_speed.is_some()
                        || movement.walk_speed.is_some()
                        || !movement.allow_weighted_movement.unwrap_or(true);
                    if changes
                        && maybe_foreign.is_none()
                        && !next.locomotion_scenes.contains(&scene_ent.root)
                    {
                        next.locomotion_scenes.push(scene_ent.root);
                    }
                    if movement.control_mode.is_some() {
                        next.control_type = Some(match movement.control_mode() {
                            AvatarControlType::CctNone => AvatarControl::None,
                            AvatarControlType::CctRelative => AvatarControl::Relative,
                            AvatarControlType::CctTank => AvatarControl::Tank,
                        })
                    }

                    next.run_speed = movement.run_speed.or(next.run_speed);
                    next.friction = movement.friction.or(next.friction);
                    next.gravity = movement.gravity.or(next.gravity);
                    next.jump_height = movement.jump_height.or(next.jump_height);
                    next.fall_speed = movement.max_fall_speed.or(next.fall_speed);
                    next.turn_speed = movement.turn_speed.or(next.turn_speed);
                    next.walk_speed = movement.walk_speed.or(next.walk_speed);
                    next.block_run |= !(movement.allow_weighted_movement.unwrap_or(true));
                    next.block_walk |= !(movement.allow_weighted_movement.unwrap_or(true));
                }
            }

            if let Some(pb_input_modifier::Mode::Standard(modifier)) = maybe_modifier
                .and_then(|m| m.0.as_ref())
                .and_then(|m| m.mode.as_ref())
            {
                let permit = maybe_foreign.is_some()
                    || match active_area.allow_locomotion {
                        PermissionState::Resolved(true) => true,
                        PermissionState::NotRequested => {
                            perms.check(
                                common::structs::PermissionType::SetLocomotion,
                                scene_ent.root,
                                active_area.entity,
                                None,
                                false,
                            );
                            active_area.allow_locomotion = PermissionState::Pending;
                            false
                        }
                        _ => false,
                    };

                if permit {
                    // a scene lifts its block by setting every flag off, which keeps the
                    // component: listed only while one is on
                    let blocks = modifier.disable_all()
                        || modifier.disable_walk()
                        || modifier.disable_run()
                        || modifier.disable_jump()
                        || modifier.disable_emote();
                    if blocks
                        && maybe_foreign.is_none()
                        && !next.locomotion_scenes.contains(&scene_ent.root)
                    {
                        next.locomotion_scenes.push(scene_ent.root);
                    }
                    next.block_all |= modifier.disable_all();
                    next.block_run |= modifier.disable_all() || modifier.disable_run();
                    next.block_walk |= modifier.disable_all() || modifier.disable_walk();
                    next.block_jump |= modifier.disable_all() || modifier.disable_jump();
                    next.block_emote |= modifier.disable_all() || modifier.disable_emote();
                }
            }
        }
        if maybe_foreign.is_none() {
            for allowed in perms.drain_success(common::structs::PermissionType::SetLocomotion) {
                for area in next.areas.iter_mut() {
                    if area.entity == allowed {
                        area.allow_locomotion = PermissionState::Resolved(true);
                    }
                }
            }

            for denied in perms.drain_fail(common::structs::PermissionType::SetLocomotion) {
                for area in next.areas.iter_mut() {
                    if area.entity == denied {
                        area.allow_locomotion = PermissionState::Resolved(false);
                    }
                }
            }
        }

        if *modifiers != *next {
            modifiers.copy_from(next);
        }

        if has_hidden_nametag != needs_hidden_nametag {
            let mut cmds = commands.entity(player);
            if has_hidden_nametag {
                cmds.try_remove::<HiddenNametag>();
            } else {
                cmds.try_insert(HiddenNametag);
            }
        }

        debug!("modifiers: {:?}", *modifiers);
    }

    for allowed in perms.drain_success(common::structs::PermissionType::HideAvatarsNametags) {
        active_hide_areas.insert(allowed, PermissionState::Resolved(true));
    }
    for denied in perms.drain_fail(common::structs::PermissionType::HideAvatarsNametags) {
        active_hide_areas.insert(denied, PermissionState::Resolved(false));
    }
    active_hide_areas.retain(|ent, _| scenes.contains(ent));
}

// The primary user's visibility is managed by user_input::manage_player_visibility.
// Pulse supplies the avatar pose. Other transports can keep the player in their rosters
// for voice and room messages while the avatar and its nametag are hidden.
fn manage_foreign_player_visibility(
    mut players: Query<(
        &mut Visibility,
        &ForeignPlayer,
        &PlayerModifiers,
        Has<BlockedOrBanned>,
    )>,
    transports: Query<&Transport>,
) {
    for (mut visibility, player, modifiers, moderated) in &mut players {
        let visible = !moderated && !modifiers.hide && player.has_pulse_transport(&transports);
        visibility.set_if_neq(if visible {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
    }
}

fn hide_nametag(
    trigger: Trigger<OnAdd, HiddenNametag>,
    attach_points: Query<&AttachPoints, Or<(With<PrimaryUser>, With<ForeignPlayer>)>>,
    mut visibilities: Query<&mut Visibility>,
) {
    let entity = trigger.target();
    let Ok(attach_points) = attach_points.get(entity) else {
        return;
    };

    let Ok(mut visibility) = visibilities.get_mut(attach_points.nametag) else {
        return;
    };
    *visibility = Visibility::Hidden;
}

fn show_nametag(
    trigger: Trigger<OnRemove, HiddenNametag>,
    attach_points: Query<&AttachPoints, Or<(With<PrimaryUser>, With<ForeignPlayer>)>>,
    mut visibilities: Query<&mut Visibility>,
) {
    let entity = trigger.target();
    let Ok(attach_points) = attach_points.get(entity) else {
        return;
    };

    let Ok(mut visibility) = visibilities.get_mut(attach_points.nametag) else {
        return;
    };
    *visibility = Visibility::Inherited;
}

#[cfg(test)]
mod tests {
    use common::{
        rpc::RpcCallEvent,
        structs::{CurrentRealm, NoRenderApp, PreviewMode},
    };
    use comms::{
        chat_reaction::ChatReactionEvent,
        global_crdt::{
            CrdtContexts, GlobalCrdtPlugin, GlobalCrdtState, NetworkUpdate, PlayerMessage,
            PlayerUpdate,
        },
        scene_messages::SceneMessageTraffic,
        SceneRoomConnection, ServerSceneRooms, TransportType,
    };
    use dcl_component::proto_components::kernel::comms::rfc4;
    use system_bridge::SystemApi;

    use super::*;

    #[test]
    fn a_pulse_departure_hides_the_avatar_until_pulse_presence_returns() {
        let mut app = App::new();
        app.insert_resource(NoRenderApp)
            .init_resource::<Time>()
            .init_resource::<CurrentRealm>()
            .init_resource::<PreviewMode>()
            .init_resource::<SceneRoomConnection>()
            .init_resource::<ServerSceneRooms>()
            .init_resource::<SceneMessageTraffic>()
            .add_event::<RpcCallEvent>()
            .add_event::<ChatReactionEvent>()
            .add_event::<SystemApi>()
            .add_plugins(GlobalCrdtPlugin)
            .add_systems(PostUpdate, manage_foreign_player_visibility);
        let context = app.world().resource::<CrdtContexts>().shared();
        let sender = app
            .world()
            .get::<GlobalCrdtState>(context)
            .unwrap()
            .get_sender();
        let mut transport = |transport_type| {
            let (sender, _) = tokio::sync::mpsc::channel(1);
            app.world_mut()
                .spawn(Transport {
                    transport_type,
                    sender,
                    control: None,
                    context,
                })
                .id()
        };
        let livekit = transport(TransportType::Livekit);
        let websocket = transport(TransportType::WebsocketRoom);
        let pulse = transport(TransportType::Pulse);
        let address = "0x1111111111111111111111111111111111111111"
            .parse()
            .unwrap();
        let send = |transport_id, message| {
            sender
                .try_send(
                    PlayerUpdate {
                        transport_id,
                        address,
                        message,
                    }
                    .into(),
                )
                .unwrap();
        };

        let join_pulse = |position_x, timestamp| {
            send(pulse, PlayerMessage::Joined);
            send(
                pulse,
                PlayerMessage::Movement {
                    movement: Box::new(rfc4::Movement {
                        position_x,
                        ..Default::default()
                    }),
                    teleport: true,
                    timestamp,
                },
            );
        };

        send(livekit, PlayerMessage::Joined);
        send(websocket, PlayerMessage::Joined);
        join_pulse(1.0, 1.0);
        app.update();
        let player = app
            .world_mut()
            .query_filtered::<Entity, With<ForeignPlayer>>()
            .single(app.world())
            .unwrap();
        app.world_mut()
            .entity_mut(player)
            .insert(PlayerModifiers::default());
        app.update();
        let visibility = |app: &App| *app.world().get::<Visibility>(player).unwrap();
        assert_eq!(visibility(&app), Visibility::Inherited);
        let initial = app.world().get::<ForeignPlayer>(player).unwrap();
        assert!(initial.transports.contains(&pulse));
        assert!(initial.transports.contains(&livekit));
        assert!(initial.transports.contains(&websocket));

        sender
            .try_send(NetworkUpdate::PlayerLeft {
                transport_id: pulse,
                address,
            })
            .unwrap();
        app.update();
        let retained = app.world().get::<ForeignPlayer>(player).unwrap();
        assert!(!retained.transports.contains(&pulse));
        assert!(retained.transports.contains(&livekit));
        assert!(retained.transports.contains(&websocket));
        assert_eq!(visibility(&app), Visibility::Hidden);

        app.world_mut().entity_mut(player).insert(BlockedOrBanned);
        join_pulse(7.0, 2.0);
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);

        app.world_mut()
            .entity_mut(player)
            .remove::<BlockedOrBanned>();
        app.world_mut()
            .get_mut::<PlayerModifiers>(player)
            .unwrap()
            .hide = true;
        app.update();
        assert_eq!(visibility(&app), Visibility::Hidden);

        app.world_mut()
            .get_mut::<PlayerModifiers>(player)
            .unwrap()
            .hide = false;
        app.update();
        assert_eq!(visibility(&app), Visibility::Inherited);
    }

    /// The guest wallet made from `seed`.
    fn guest(seed: u8) -> wallet::Wallet {
        let mut wallet = wallet::Wallet::default();
        wallet.finalize_as_guest_with_seed([seed; 32]);
        wallet
    }

    fn standing_in(parcel: IVec2) -> GlobalTransform {
        use crate::initialize_scene::PARCEL_SIZE;
        GlobalTransform::from_xyz(
            parcel.x as f32 * PARCEL_SIZE + 8.0,
            0.0,
            -(parcel.y as f32 * PARCEL_SIZE + 8.0),
        )
    }

    /// The two systems over the scene "banned" on parcel 0,0 and the scene "other" on 1,0, with
    /// the local player standing in the first and a remote player that Pulse reports, placed by
    /// [`place`]. Returns the app, the local player and the remote one.
    fn app_with_a_remote_player() -> (App, Entity, Entity) {
        use crate::{
            initialize_scene::{LiveScenes, PointerResult, PortableScenes},
            permissions::PermissionManager,
        };
        use common::structs::{AppConfig, PermissionUsed};

        let mut app = App::new();
        app.insert_resource(NoRenderApp)
            .init_resource::<Time>()
            .init_resource::<CurrentRealm>()
            .init_resource::<PreviewMode>()
            .init_resource::<SceneRoomConnection>()
            .init_resource::<ServerSceneRooms>()
            .init_resource::<SceneMessageTraffic>()
            .init_resource::<comms::SceneAdmission>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .init_resource::<AppConfig>()
            .init_resource::<PermissionManager>()
            .insert_resource(guest(1))
            .add_event::<RpcCallEvent>()
            .add_event::<ChatReactionEvent>()
            .add_event::<SystemApi>()
            .add_event::<PermissionUsed>()
            .add_plugins(GlobalCrdtPlugin)
            .add_systems(
                Update,
                (
                    update_avatar_modifier_area,
                    manage_foreign_player_visibility,
                )
                    .chain(),
            );

        let mut pointers = ScenePointers::default();
        pointers.set_realm(IVec2::splat(-10), IVec2::splat(10));
        for (x, hash) in [(0, "banned"), (1, "other")] {
            pointers.insert(
                IVec2::new(x, 0),
                PointerResult::Exists {
                    hash: hash.to_owned(),
                    urn: None,
                },
            );
        }
        app.insert_resource(pointers);

        let local = app
            .world_mut()
            .spawn((
                PrimaryUser::default(),
                PlayerModifiers::default(),
                standing_in(IVec2::ZERO),
            ))
            .id();
        app.insert_resource(PrimaryPlayerRes(local));

        let context = app.world().resource::<CrdtContexts>().shared();
        let sender = app
            .world()
            .get::<GlobalCrdtState>(context)
            .unwrap()
            .get_sender();
        let (transport_sender, _) = tokio::sync::mpsc::channel(1);
        let pulse = app
            .world_mut()
            .spawn(Transport {
                transport_type: TransportType::Pulse,
                sender: transport_sender,
                control: None,
                context,
            })
            .id();
        let address = "0x1111111111111111111111111111111111111111"
            .parse()
            .unwrap();
        let arrival = PlayerMessage::Movement {
            movement: Box::new(rfc4::Movement {
                position_x: 1.0,
                ..Default::default()
            }),
            teleport: true,
            timestamp: 1.0,
        };
        for message in [PlayerMessage::Joined, arrival] {
            sender
                .try_send(
                    PlayerUpdate {
                        transport_id: pulse,
                        address,
                        message,
                    }
                    .into(),
                )
                .unwrap();
        }
        app.update();
        let remote = app
            .world_mut()
            .query_filtered::<Entity, With<ForeignPlayer>>()
            .single(app.world())
            .unwrap();
        app.world_mut()
            .entity_mut(remote)
            .insert(PlayerModifiers::default());
        (app, local, remote)
    }

    /// Stands `player` in `parcel` and runs a frame.
    fn place(app: &mut App, player: Entity, parcel: IVec2) {
        app.world_mut()
            .entity_mut(player)
            .insert(standing_in(parcel));
        app.update();
    }

    /// The scene room of "banned" refuses the local player as banned (`refused`), or admits
    /// them, and a frame runs.
    fn admission(app: &mut App, refused: bool) {
        let local = app.world().resource::<wallet::Wallet>().address().unwrap();
        let admission = if refused {
            comms::SceneAdmission::from_refusal(
                403,
                Some("User is banned from this scene"),
                false,
                "banned",
            )
        } else {
            comms::SceneAdmission::allowed("banned")
        };
        app.insert_resource(admission.for_session("", local));
        app.update();
    }

    fn hidden(app: &App, player: Entity) -> bool {
        app.world().get::<PlayerModifiers>(player).unwrap().hide
    }

    #[test]
    fn players_in_a_refused_scene_are_hidden_and_those_outside_are_not() {
        let (mut app, local, remote) = app_with_a_remote_player();
        let visibility = |app: &App| *app.world().get::<Visibility>(remote).unwrap();

        // no ban: no one is hidden
        place(&mut app, remote, IVec2::ZERO);
        assert!(!hidden(&app, remote));
        assert_eq!(visibility(&app), Visibility::Inherited);

        admission(&mut app, true);
        assert!(hidden(&app, remote));
        assert_eq!(visibility(&app), Visibility::Hidden);
        assert!(
            !hidden(&app, local),
            "the local player is never hidden by their own ban"
        );

        // next door, and on land with no scene
        place(&mut app, remote, IVec2::new(1, 0));
        assert!(!hidden(&app, remote));
        assert_eq!(visibility(&app), Visibility::Inherited);
        place(&mut app, remote, IVec2::new(5, 5));
        assert!(!hidden(&app, remote));
    }

    #[test]
    fn the_hide_follows_the_player_and_the_ban() {
        let (mut app, _, remote) = app_with_a_remote_player();
        place(&mut app, remote, IVec2::ZERO);
        admission(&mut app, true);
        assert!(hidden(&app, remote));

        // walks out of the scene, and back in
        place(&mut app, remote, IVec2::new(1, 0));
        assert!(!hidden(&app, remote));
        place(&mut app, remote, IVec2::ZERO);
        assert!(hidden(&app, remote));

        // a fresh admission lifts the ban
        admission(&mut app, false);
        assert!(!hidden(&app, remote));
    }

    /// The two systems on a player standing in the parcel scene, a step from the neighbour's
    /// parcel, with `area` belonging to the neighbour and reaching over the border. Returns
    /// what is in force after a few frames, and whether the player's nametag is hidden.
    fn in_force_with_a_neighbours_area(
        area: PbAvatarModifierArea,
    ) -> (Vec<(String, common::structs::PermissionType)>, bool) {
        use crate::{
            initialize_scene::{LiveScenes, PointerResult, PortableScenes, ScenePointers},
            permissions::{publish_permissions_in_force, PermissionManager, PermissionsInForce},
        };
        use common::structs::{AppConfig, PermissionUsed, PrimaryCamera, PrimaryUser};
        use dcl_types::SceneId;

        let mut app = App::new();
        app.init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .init_resource::<AppConfig>()
            .init_resource::<CurrentRealm>()
            .init_resource::<PreviewMode>()
            .init_resource::<comms::SceneAdmission>()
            .init_resource::<wallet::Wallet>()
            .init_resource::<PermissionManager>()
            .init_resource::<PermissionsInForce>()
            .add_event::<PermissionUsed>()
            .add_systems(
                Update,
                (update_avatar_modifier_area, publish_permissions_in_force).chain(),
            );
        let at = GlobalTransform::from_xyz(15.9, 0.0, -8.0);
        let player = app.world_mut().spawn((PrimaryUser::default(), at)).id();
        app.insert_resource(PrimaryPlayerRes(player));
        app.world_mut().spawn(PrimaryCamera::default());

        let mut scene = |hash: &str, parcel: IVec2| {
            let scene = app.world_mut().spawn_empty().id();
            let context = RendererSceneContext::new(
                SceneId::DUMMY,
                hash.to_owned(),
                "storage_root".to_owned(),
                false,
                0,
                "title".to_owned(),
                parcel,
                bevy::platform::collections::HashSet::from_iter([parcel]),
                vec![],
                Default::default(),
                vec![],
                scene,
                0.0,
                false,
                "sdk_version",
                false,
                false,
            );
            app.world_mut().entity_mut(scene).insert(context);
            app.world_mut()
                .resource_mut::<LiveScenes>()
                .scenes
                .insert(hash.to_owned(), scene);
            app.world_mut().resource_mut::<ScenePointers>().insert(
                parcel,
                PointerResult::Exists {
                    hash: hash.to_owned(),
                    urn: None,
                },
            );
            scene
        };
        scene("parcel", IVec2::ZERO);
        let neighbour = scene("neighbour", IVec2::new(1, 0));
        app.world_mut().spawn((
            SceneEntity {
                root: neighbour,
                scene_id: SceneId::DUMMY,
                id: SceneEntityId::from_proto_u32(600),
            },
            AvatarModifierArea(PbAvatarModifierArea {
                area: Some(dcl_component::proto_components::common::Vector3 {
                    x: 4.0,
                    y: 4.0,
                    z: 4.0,
                }),
                ..area
            }),
            at,
        ));

        for _ in 0..4 {
            app.update();
        }
        (
            app.world().resource::<PermissionsInForce>().0.clone(),
            app.world().entity(player).contains::<HiddenNametag>(),
        )
    }

    #[test]
    fn a_neighbours_nametag_area_is_in_force_under_the_neighbour() {
        use common::structs::PermissionType;
        // the neighbour's area hides nametags only
        let (in_force, nametag_hidden) = in_force_with_a_neighbours_area(PbAvatarModifierArea {
            modifiers: vec![AvatarModifierType::AmtHideNametags as i32],
            ..Default::default()
        });
        assert!(nametag_hidden);
        assert_eq!(
            in_force,
            [("neighbour".to_owned(), PermissionType::HideAvatarsNametags)]
        );
    }

    #[test]
    fn movement_settings_are_in_force_only_while_they_change_something() {
        use common::structs::PermissionType;
        use dcl_component::proto_components::sdk::components::AvatarMovementSettings;
        // granted, and nothing set: nothing acts on the player
        let (in_force, _) = in_force_with_a_neighbours_area(PbAvatarModifierArea {
            movement_settings: Some(AvatarMovementSettings::default()),
            ..Default::default()
        });
        assert_eq!(in_force, []);

        let (in_force, _) = in_force_with_a_neighbours_area(PbAvatarModifierArea {
            movement_settings: Some(AvatarMovementSettings {
                run_speed: Some(1.0),
                ..Default::default()
            }),
            ..Default::default()
        });
        assert_eq!(
            in_force,
            [("neighbour".to_owned(), PermissionType::SetLocomotion)]
        );
    }

    #[test]
    fn steady_state_frame_does_not_mark_player_modifiers_changed() {
        use crate::{
            initialize_scene::{LiveScenes, PointerResult, PortableScenes, ScenePointers},
            permissions::PermissionManager,
        };
        use common::structs::{AppConfig, PermissionUsed, PrimaryCamera, PrimaryUser};
        use dcl_types::SceneId;

        let mut app = App::new();
        app.init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .init_resource::<AppConfig>()
            .init_resource::<CurrentRealm>()
            .init_resource::<PreviewMode>()
            .init_resource::<comms::SceneAdmission>()
            .init_resource::<wallet::Wallet>()
            .init_resource::<PermissionManager>()
            .add_event::<PermissionUsed>()
            .add_systems(Update, update_avatar_modifier_area);

        let at = standing_in(IVec2::ZERO);
        let player = app
            .world_mut()
            .spawn((PrimaryUser::default(), PlayerModifiers::default(), at))
            .id();
        app.insert_resource(PrimaryPlayerRes(player));
        app.world_mut().spawn(PrimaryCamera::default());

        let scene = app.world_mut().spawn_empty().id();
        let context = RendererSceneContext::new(
            SceneId::DUMMY,
            "parcel".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::ZERO,
            bevy::platform::collections::HashSet::from_iter([IVec2::ZERO]),
            vec![],
            Default::default(),
            vec![],
            scene,
            0.0,
            false,
            "sdk_version",
            false,
            false,
        );
        app.world_mut().entity_mut(scene).insert(context);
        app.world_mut()
            .resource_mut::<LiveScenes>()
            .scenes
            .insert("parcel".to_owned(), scene);
        app.world_mut().resource_mut::<ScenePointers>().insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "parcel".to_owned(),
                urn: None,
            },
        );
        let area_ent = app
            .world_mut()
            .spawn((
                SceneEntity {
                    root: scene,
                    scene_id: SceneId::DUMMY,
                    id: SceneEntityId::from_proto_u32(700),
                },
                AvatarModifierArea(PbAvatarModifierArea {
                    area: Some(dcl_component::proto_components::common::Vector3 {
                        x: 6.0,
                        y: 6.0,
                        z: 6.0,
                    }),
                    modifiers: vec![AvatarModifierType::AmtHideAvatars as i32],
                    ..Default::default()
                }),
                at,
            ))
            .id();

        // Settle area entry and hide permission.
        for _ in 0..4 {
            app.update();
        }
        assert!(app.world().get::<PlayerModifiers>(player).unwrap().hide);

        // Steady-state frames should not advance PlayerModifiers' change tick.
        let last_changed = |app: &App| {
            app.world()
                .entity(player)
                .get_ref::<PlayerModifiers>()
                .unwrap()
                .last_changed()
        };
        let tick_before = last_changed(&app);
        app.update();
        assert_eq!(last_changed(&app), tick_before);
        app.update();
        assert_eq!(last_changed(&app), tick_before);

        // Despawning the area must clear modifiers and advance the change tick.
        app.world_mut().despawn(area_ent);
        app.update();
        assert_ne!(last_changed(&app), tick_before);
        assert!(!app.world().get::<PlayerModifiers>(player).unwrap().hide);
    }

    #[test]
    fn exclude_ids_skips_excluded_player_inside_bounds() {
        use crate::{
            initialize_scene::{LiveScenes, PointerResult, PortableScenes, ScenePointers},
            permissions::PermissionManager,
        };
        use common::structs::{AppConfig, PermissionUsed, PrimaryCamera, PrimaryUser};
        use dcl_types::SceneId;

        let mut app = App::new();
        app.init_resource::<ScenePointers>()
            .init_resource::<LiveScenes>()
            .init_resource::<PortableScenes>()
            .init_resource::<AppConfig>()
            .init_resource::<CurrentRealm>()
            .init_resource::<PreviewMode>()
            .init_resource::<comms::SceneAdmission>()
            .init_resource::<wallet::Wallet>()
            .init_resource::<PermissionManager>()
            .add_event::<PermissionUsed>()
            .add_systems(Update, update_avatar_modifier_area);

        let excluded_addr = "0x1111111111111111111111111111111111111111"
            .parse()
            .unwrap();
        let at = standing_in(IVec2::ZERO);
        let player = app
            .world_mut()
            .spawn((
                PrimaryUser::default(),
                PlayerAddress(excluded_addr),
                PlayerModifiers::default(),
                at,
            ))
            .id();
        app.insert_resource(PrimaryPlayerRes(player));
        app.world_mut().spawn(PrimaryCamera::default());

        let scene = app.world_mut().spawn_empty().id();
        let context = RendererSceneContext::new(
            SceneId::DUMMY,
            "parcel".to_owned(),
            "storage_root".to_owned(),
            false,
            0,
            "title".to_owned(),
            IVec2::ZERO,
            bevy::platform::collections::HashSet::from_iter([IVec2::ZERO]),
            vec![],
            Default::default(),
            vec![],
            scene,
            0.0,
            false,
            "sdk_version",
            false,
            false,
        );
        app.world_mut().entity_mut(scene).insert(context);
        app.world_mut()
            .resource_mut::<LiveScenes>()
            .scenes
            .insert("parcel".to_owned(), scene);
        app.world_mut().resource_mut::<ScenePointers>().insert(
            IVec2::ZERO,
            PointerResult::Exists {
                hash: "parcel".to_owned(),
                urn: None,
            },
        );
        app.world_mut().spawn((
            SceneEntity {
                root: scene,
                scene_id: SceneId::DUMMY,
                id: SceneEntityId::from_proto_u32(701),
            },
            AvatarModifierArea(PbAvatarModifierArea {
                area: Some(dcl_component::proto_components::common::Vector3 {
                    x: 6.0,
                    y: 6.0,
                    z: 6.0,
                }),
                exclude_ids: vec![format!("{excluded_addr:#x}")],
                modifiers: vec![AvatarModifierType::AmtHideAvatars as i32],
                ..Default::default()
            }),
            at,
        ));

        for _ in 0..4 {
            app.update();
        }
        assert!(!app.world().get::<PlayerModifiers>(player).unwrap().hide);

        // Changing the player's address to one not in exclude_ids activates the area.
        app.world_mut().entity_mut(player).insert(PlayerAddress(
            "0x2222222222222222222222222222222222222222"
                .parse()
                .unwrap(),
        ));
        for _ in 0..4 {
            app.update();
        }
        assert!(app.world().get::<PlayerModifiers>(player).unwrap().hide);
    }
}
