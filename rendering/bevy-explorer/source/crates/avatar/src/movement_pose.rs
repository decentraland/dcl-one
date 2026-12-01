use std::{
    sync::{Arc, RwLock},
    time::Duration,
};

use bevy::{
    animation::{animated_field, graph::AnimationNodeType, AnimationTargetId},
    math::curve::{ConstantCurve, Curve, Interval},
    prelude::*,
};
use common::movement_pose::{MovementPoseSample, BONE_NAMES};

#[derive(Clone, Copy)]
struct Bone {
    target: AnimationTargetId,
    bind: Transform,
}

#[derive(Component)]
pub(crate) struct MovementPoseRig([Option<Bone>; BONE_NAMES.len()]);

/// This avatar is using an already composed locomotion pose this frame.
#[derive(Component)]
pub(crate) struct MovementPoseActive;

impl MovementPoseRig {
    pub(crate) fn for_body(body_shape: &str) -> Option<Self> {
        [
            "urn:decentraland:off-chain:base-avatars:basemale",
            "urn:decentraland:off-chain:base-avatars:basefemale",
        ]
        .iter()
        .any(|shape| body_shape.eq_ignore_ascii_case(shape))
        .then_some(Self([None; BONE_NAMES.len()]))
    }

    pub(crate) fn bind_bone(&mut self, name: &str, target: AnimationTargetId, bind: Transform) {
        if let Some(index) = BONE_NAMES.iter().position(|bone| *bone == name) {
            self.0[index] = Some(Bone { target, bind });
        }
    }

    pub(crate) fn is_complete(&self) -> bool {
        self.0.iter().all(Option::is_some)
    }
}

#[derive(Debug, Default)]
struct PoseValues {
    rotations: [Quat; BONE_NAMES.len()],
    hips: Vec3,
}

type SharedPose = Arc<RwLock<PoseValues>>;

#[derive(Clone, Debug, Reflect)]
#[reflect(from_reflect = false)]
struct StreamedRotation {
    #[reflect(ignore)]
    pose: SharedPose,
    bone: usize,
}

impl Curve<Quat> for StreamedRotation {
    fn domain(&self) -> Interval {
        Interval::UNIT
    }

    fn sample_unchecked(&self, _time: f32) -> Quat {
        self.pose.read().unwrap().rotations[self.bone]
    }
}

#[derive(Clone, Debug, Reflect)]
#[reflect(from_reflect = false)]
struct StreamedHips {
    #[reflect(ignore)]
    pose: SharedPose,
}

impl Curve<Vec3> for StreamedHips {
    fn domain(&self) -> Interval {
        Interval::UNIT
    }

    fn sample_unchecked(&self, _time: f32) -> Vec3 {
        self.pose.read().unwrap().hips
    }
}

/// One reusable graph node on the dressed avatar. It is the base slot for the normal emote mixer.
pub(crate) struct MovementPosePlayer {
    graph: AssetId<AnimationGraph>,
    node: AnimationNodeIndex,
    bind: [Bone; BONE_NAMES.len()],
    shared: SharedPose,
    pub(crate) active: bool,
}

impl MovementPosePlayer {
    pub(crate) fn bind(
        existing: &mut Option<Self>,
        rig: &MovementPoseRig,
        graph_id: AssetId<AnimationGraph>,
        graphs: &mut Assets<AnimationGraph>,
        clips: &mut Assets<AnimationClip>,
    ) -> bool {
        if !rig.is_complete() {
            return false;
        }
        let bind = rig.0.map(Option::unwrap);
        if existing.as_ref().is_some_and(|existing| {
            existing.graph == graph_id
                && existing
                    .bind
                    .iter()
                    .zip(bind)
                    .all(|(a, b)| a.target == b.target && a.bind == b.bind)
        }) {
            return true;
        }
        let Some(graph) = graphs.get_mut(graph_id) else {
            return false;
        };
        let shared = SharedPose::default();
        let mut clip = AnimationClip::default();
        for (index, bone) in bind.iter().enumerate() {
            clip.add_curve_to_target(
                bone.target,
                AnimatableCurve::new(
                    animated_field!(Transform::rotation),
                    StreamedRotation {
                        pose: shared.clone(),
                        bone: index,
                    },
                ),
            );
            if index == 0 {
                clip.add_curve_to_target(
                    bone.target,
                    AnimatableCurve::new(
                        animated_field!(Transform::translation),
                        StreamedHips {
                            pose: shared.clone(),
                        },
                    ),
                );
            } else {
                clip.add_curve_to_target(
                    bone.target,
                    AnimatableCurve::new(
                        animated_field!(Transform::translation),
                        ConstantCurve::new(Interval::UNIT, bone.bind.translation),
                    ),
                );
            }
        }
        let handle = clips.add(clip);
        let reused = existing
            .as_ref()
            .filter(|existing| existing.graph == graph_id);
        let node = if let Some(existing) = reused {
            graph.get_mut(existing.node).unwrap().node_type = AnimationNodeType::Clip(handle);
            existing.node
        } else {
            graph.add_clip(handle, 1.0, graph.root)
        };
        *existing = Some(Self {
            graph: graph_id,
            node,
            bind,
            shared,
            active: reused.is_some_and(|existing| existing.active),
        });
        true
    }

    pub(crate) fn play(
        &mut self,
        player: &mut AnimationPlayer,
        transitions: &mut AnimationTransitions,
        sample: &MovementPoseSample,
    ) {
        {
            let mut values = self.shared.write().unwrap();
            for (index, bind) in self.bind.iter().enumerate() {
                values.rotations[index] = sample.rotations[index].unwrap_or(bind.bind.rotation);
            }
            values.hips = self.bind[0].bind.translation + sample.hips_offset;
        }
        if !self.active {
            transitions
                .play(player, self.node, Duration::from_secs_f32(0.12))
                .repeat()
                .set_speed(0.0);
            self.active = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::animation::{AnimationPlugin, AnimationTarget};

    fn clip(
        hips: AnimationTargetId,
        head: AnimationTargetId,
        offset: f32,
        yaw: f32,
    ) -> AnimationClip {
        let mut clip = AnimationClip::default();
        clip.add_curve_to_target(
            hips,
            AnimatableCurve::new(
                animated_field!(Transform::translation),
                ConstantCurve::new(Interval::UNIT, Vec3::Y * offset),
            ),
        );
        clip.add_curve_to_target(
            head,
            AnimatableCurve::new(
                animated_field!(Transform::rotation),
                ConstantCurve::new(Interval::UNIT, Quat::from_rotation_y(yaw)),
            ),
        );
        clip
    }

    #[test]
    fn a_streamed_base_blends_with_upper_body_and_yields_to_full_body() {
        let mut app = App::new();
        app.add_plugins((MinimalPlugins, AssetPlugin::default(), AnimationPlugin));
        let world = app.world_mut();
        let targets = BONE_NAMES.map(|name| AnimationTargetId::from_name(&Name::new(name)));
        let hips = targets[0];
        let head = targets[5];
        let mut graph = AnimationGraph::new();
        graph.add_target_to_mask_group(hips, 0);

        let mut rig =
            MovementPoseRig::for_body("urn:decentraland:off-chain:base-avatars:BaseFemale")
                .unwrap();
        for (index, name) in BONE_NAMES.iter().enumerate() {
            rig.bind_bone(name, targets[index], Transform::IDENTITY);
        }
        let mut clips = world.resource_mut::<Assets<AnimationClip>>();
        let upper =
            graph.add_clip_with_mask(clips.add(clip(hips, head, 0.8, 0.8)), 1, 1.0, graph.root);
        let full = graph.add_clip(clips.add(clip(hips, head, 0.9, 0.9)), 1.0, graph.root);
        let handle = world.resource_mut::<Assets<AnimationGraph>>().add(graph);
        let mut binding = None;
        world.resource_scope(|world, mut graphs: Mut<Assets<AnimationGraph>>| {
            assert!(MovementPosePlayer::bind(
                &mut binding,
                &rig,
                handle.id(),
                &mut graphs,
                &mut world.resource_mut::<Assets<AnimationClip>>()
            ));
        });
        let mut binding = binding.unwrap();
        let mut sample = MovementPoseSample {
            rotations: [None; BONE_NAMES.len()],
            hips_offset: Vec3::Y * 0.3,
        };
        sample.rotations[5] = Some(Quat::from_rotation_y(0.2));

        let mut player = AnimationPlayer::default();
        let mut transitions = AnimationTransitions::new();
        binding.play(&mut player, &mut transitions, &sample);
        player.play(upper).repeat();
        let player = world
            .spawn((player, transitions, AnimationGraphHandle(handle)))
            .id();
        let hips_entity = world
            .spawn((Transform::default(), AnimationTarget { id: hips, player }))
            .id();
        let head_entity = world
            .spawn((Transform::default(), AnimationTarget { id: head, player }))
            .id();
        app.update();

        let transform = |app: &App, entity| *app.world().get::<Transform>(entity).unwrap();
        let near = |a: f32, b: f32| assert!((a - b).abs() < 1e-5, "{a} vs {b}");
        let yaw = |rotation: Quat| rotation.to_euler(EulerRot::YXZ).0;
        near(transform(&app, hips_entity).translation.y, 0.3);
        near(yaw(transform(&app, head_entity).rotation), 0.5);

        // The reused graph node reads the next scene pose without a new clip/fade.
        sample.hips_offset.y = 0.4;
        {
            let world = app.world_mut();
            let (mut player, mut transitions) = world
                .query::<(&mut AnimationPlayer, &mut AnimationTransitions)>()
                .get_mut(world, player)
                .unwrap();
            binding.play(&mut player, &mut transitions, &sample);
        }
        app.update();
        near(transform(&app, hips_entity).translation.y, 0.4);

        // The normal full-body path takes over the same base slot.
        {
            let world = app.world_mut();
            let (mut player, mut transitions) = world
                .query::<(&mut AnimationPlayer, &mut AnimationTransitions)>()
                .get_mut(world, player)
                .unwrap();
            player.stop(upper);
            transitions.play(&mut player, full, Duration::ZERO).repeat();
        }
        app.update();
        near(transform(&app, hips_entity).translation.y, 0.9);
        near(yaw(transform(&app, head_entity).rotation), 0.9);
    }
}
