//! Spring bones in the preview. The Explorer's simulation (`avatar::spring_bones`) swings the
//! extra bones of the subjects' wearables (hair, tails, capes); the preview turns it on, ranks the
//! subjects from its own camera, and lets the host set an item's parameters
//! (`physics.setSpringBonesParams`) in place of those the item declares in its metadata.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use avatar::{
    spring_bones::{chains::DEFAULT_PARAMS, SpringChains, SpringSimulation},
    AvatarShape,
};
use bevy::{gltf::Gltf, prelude::*};
use collectibles::{
    spring_bones::{spring_bone_models, SpringBoneModel, SpringBoneParams},
    urn::CollectibleUrn,
    wearables::Wearable,
    CollectibleError, CollectibleManager,
};

use crate::{
    host::{emit, Event, PreviewItem},
    PreviewAvatar,
};

/// The spring-bone parameters the host set, by item urn (lower case), and the pose reads waiting
/// for an answer.
#[derive(Resource, Default)]
pub struct SpringBonesHost {
    params: HashMap<String, Arc<SpringBoneModel>>,
    pose_requests: Vec<String>,
}

impl SpringBonesHost {
    /// Holds `params` (bone name to `@dcl/schemas` `SpringBoneParams`) for the item `urn`,
    /// replacing what an earlier call set. They are read as the Explorer reads one model of a
    /// wearable's `springBones` metadata: a bone that does not parse is left out, values out of
    /// range are clamped, a field left out is zero.
    pub fn set(&mut self, urn: &str, params: &serde_json::Value) {
        let block = serde_json::json!({ "version": 1, "models": { "host": params } });
        let model = spring_bone_models(Some(&block), urn)
            .remove("host")
            .unwrap_or_default();
        self.params.insert(urn.to_lowercase(), model);
    }

    pub fn request_poses(&mut self, id: String) {
        self.pose_requests.push(id);
    }
}

/// The parameters of a bone of an item under `model`: the bone's own entry, else that of the
/// nearest bone above it that has one, else the default, as the Explorer resolves a wearable's
/// declared parameters. The wearable's bones hang off the body's bones by then, under the names
/// the wearable's own copies of them have.
fn resolve(
    joint: Entity,
    nodes: &Query<(&Name, Option<&ChildOf>)>,
    model: &SpringBoneModel,
) -> SpringBoneParams {
    let mut next = Some(joint);
    // a hierarchy is finite, but never walk more than any avatar holds
    for _ in 0..256 {
        let Some((name, parent)) = next.and_then(|entity| nodes.get(entity).ok()) else {
            break;
        };
        if let Some(params) = model.get(name.as_str()) {
            return *params;
        }
        next = parent.map(ChildOf::parent);
    }
    DEFAULT_PARAMS
}

/// Puts the host's parameters on the bones of each item they were set for, in every subject that
/// wears it: when the call comes, and on every build of a subject (a reload builds afresh). A
/// subject whose bones changed starts its simulation again from where they stand, with the new
/// parameters. The item's bones are the joints whose names its model file has; a build waits
/// here while that file's description loads.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn apply_spring_bone_params(
    mut commands: Commands,
    host: Res<SpringBonesHost>,
    subjects: Query<(&AvatarShape, &Children), Or<(With<PreviewAvatar>, With<PreviewItem>)>>,
    mut builds: Query<(Entity, &mut SpringChains, Has<SpringSimulation>)>,
    nodes: Query<(&Name, Option<&ChildOf>)>,
    mut wearables: CollectibleManager<Wearable>,
    gltfs: Res<Assets<Gltf>>,
    mut pending: Local<HashSet<Entity>>,
) {
    for (_, children) in subjects.iter() {
        for child in children.iter() {
            // a fresh build is one whose chains were added since this last ran
            if let Ok((build, chains, _)) = builds.get_mut(child) {
                if host.is_changed() || chains.is_added() {
                    pending.insert(build);
                }
            }
        }
    }
    if pending.is_empty() || host.params.is_empty() {
        pending.clear();
        return;
    }

    for (shape, children) in subjects.iter() {
        let body = shape
            .0
            .body_shape
            .as_deref()
            .and_then(|body| CollectibleUrn::<Wearable>::new(body).ok())
            .unwrap_or_else(collectibles::base_wearables::default_bodyshape_urn);
        for child in children.iter() {
            if !pending.contains(&child) {
                continue;
            }
            let Ok((build, mut chains, simulating)) = builds.get_mut(child) else {
                continue;
            };
            let mut waiting = false;
            let mut changed = false;
            for urn in &shape.0.wearables {
                let Some(model) = host.params.get(&urn.to_lowercase()) else {
                    continue;
                };
                let Ok(urn) = CollectibleUrn::<Wearable>::new(urn) else {
                    continue;
                };
                let gltf = match wearables.get_representation(&urn, body.as_str()) {
                    Ok(wearable) => wearable.model.as_ref().map(|model| model.gltf.clone()),
                    Err(CollectibleError::Loading) => {
                        waiting = true;
                        continue;
                    }
                    Err(_) => None,
                };
                let Some(gltf) = gltf else {
                    continue;
                };
                let Some(gltf) = gltfs.get(&gltf) else {
                    waiting = true;
                    continue;
                };
                // the comparison reads the chains; only a real change counts as one
                for joint in chains
                    .bypass_change_detection()
                    .0
                    .iter_mut()
                    .flat_map(|chain| chain.joints.iter_mut())
                {
                    let Ok((name, _)) = nodes.get(joint.entity) else {
                        continue;
                    };
                    if !gltf.named_nodes.contains_key(name.as_str()) {
                        continue;
                    }
                    let params = resolve(joint.entity, &nodes, model);
                    if joint.params != params {
                        joint.params = params;
                        changed = true;
                    }
                }
            }
            if changed {
                chains.set_changed();
                if simulating {
                    commands.entity(build).try_remove::<SpringSimulation>();
                }
            }
            if !waiting {
                pending.remove(&build);
            }
        }
    }
    // a build that went away while it waited
    pending.retain(|build| builds.contains(*build));
}

/// Answers the pose reads (`springBonePoses`, the page's debugging hook): for each chain of the
/// subjects in view, where its last bone stands in the frame of the bone it hangs off, in metres.
/// It stays put while the bones are rigid, and moves as they swing.
#[allow(clippy::type_complexity)]
pub fn answer_spring_bone_poses(
    mut host: ResMut<SpringBonesHost>,
    subjects: Query<&Children, Or<(With<PreviewAvatar>, With<PreviewItem>)>>,
    builds: Query<(&SpringChains, &InheritedVisibility)>,
    transforms: Query<&GlobalTransform>,
) {
    if host.pose_requests.is_empty() {
        return;
    }
    let mut tips = Vec::new();
    for children in subjects.iter() {
        for (chains, visibility) in children.iter().filter_map(|child| builds.get(child).ok()) {
            if !visibility.get() {
                continue;
            }
            for chain in &chains.0 {
                let (Some(tip), Ok(anchor)) = (chain.joints.last(), transforms.get(chain.anchor))
                else {
                    continue;
                };
                let Ok(tip) = transforms.get(tip.entity) else {
                    continue;
                };
                // turned into the anchor's frame but not scaled by it: the body's bones carry
                // the armature's scale
                let (_, rotation, translation) = anchor.to_scale_rotation_translation();
                let local = rotation.inverse() * (tip.translation() - translation);
                tips.push(local.to_array());
            }
        }
    }
    for id in host.pose_requests.drain(..) {
        emit(&Event::SpringBonePoses {
            id,
            tips: tips.clone(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::ecs::system::RunSystemOnce;

    #[test]
    fn host_params_read_as_the_explorer_reads_declared_ones() {
        let mut host = SpringBonesHost::default();
        host.set(
            "URN:Decentraland:off-chain:base-avatars:preview-hair",
            &serde_json::json!({
                "Hair_1": { "stiffness": 4, "gravityPower": 0.5, "gravityDir": [0, -1, 0], "drag": 0.5, "isRoot": true },
                "Hair_2": { "stiffness": "stiff" },
                "Hair_3": { "drag": 7 },
            }),
        );

        let model = &host.params["urn:decentraland:off-chain:base-avatars:preview-hair"];
        assert_eq!(
            model["Hair_1"],
            SpringBoneParams {
                stiffness: 4.0,
                drag: 0.5,
                gravity_dir: Vec3::NEG_Y,
                gravity_power: 0.5,
            }
        );
        // a bone that does not parse is left out, a value out of range is clamped
        assert!(!model.contains_key("Hair_2"));
        assert_eq!(model["Hair_3"].drag, 1.0);
    }

    #[test]
    fn a_call_replaces_the_earlier_one_and_anything_but_bones_sets_none() {
        let mut host = SpringBonesHost::default();
        host.set("urn:a", &serde_json::json!({ "Hair_1": { "drag": 0.2 } }));
        host.set("urn:a", &serde_json::json!({ "Hair_2": { "drag": 0.3 } }));
        assert!(!host.params["urn:a"].contains_key("Hair_1"));
        host.set("urn:a", &serde_json::json!([1, 2]));
        assert!(host.params["urn:a"].is_empty());
    }

    #[derive(Resource)]
    struct Probe(Entity, SpringBoneModel, Option<SpringBoneParams>);

    fn probe(mut probe: ResMut<Probe>, nodes: Query<(&Name, Option<&ChildOf>)>) {
        probe.2 = Some(resolve(probe.0, &nodes, &probe.1));
    }

    #[test]
    fn a_bone_takes_its_own_entry_else_the_nearest_above_else_the_default() {
        let mut world = World::new();
        let head = world.spawn(Name::new("Avatar_Head")).id();
        let first = world.spawn((Name::new("Hair_1"), ChildOf(head))).id();
        let second = world.spawn((Name::new("Hair_2"), ChildOf(first))).id();
        let stiff = SpringBoneParams {
            stiffness: 4.0,
            ..default()
        };
        let resolved = |world: &mut World, joint, model: &[(&str, SpringBoneParams)]| {
            let model = model.iter().map(|(n, p)| (n.to_string(), *p)).collect();
            world.insert_resource(Probe(joint, model, None));
            world.run_system_once(probe).unwrap();
            world.resource::<Probe>().2.unwrap()
        };

        assert_eq!(resolved(&mut world, second, &[("Hair_1", stiff)]), stiff);
        assert_eq!(
            resolved(
                &mut world,
                second,
                &[("Hair_2", default()), ("Hair_1", stiff)]
            ),
            SpringBoneParams::default()
        );
        // a body bone's entry counts for what hangs off it
        assert_eq!(
            resolved(&mut world, first, &[("Avatar_Head", stiff)]),
            stiff
        );
        assert_eq!(
            resolved(&mut world, first, &[("Tail", stiff)]),
            DEFAULT_PARAMS
        );
    }
}
