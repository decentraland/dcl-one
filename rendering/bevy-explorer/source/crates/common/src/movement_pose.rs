use std::sync::Arc;

use bevy::prelude::*;
use dcl_component::proto_components::sdk::components::MovementPose;

/// Bone order follows the `MovementPoseBone` protocol enum (with index zero omitted).
pub const BONE_NAMES: [&str; 22] = [
    "avatar_hips",
    "avatar_spine",
    "avatar_spine1",
    "avatar_spine2",
    "avatar_neck",
    "avatar_head",
    "avatar_leftshoulder",
    "avatar_leftarm",
    "avatar_leftforearm",
    "avatar_lefthand",
    "avatar_rightshoulder",
    "avatar_rightarm",
    "avatar_rightforearm",
    "avatar_righthand",
    "avatar_leftupleg",
    "avatar_leftleg",
    "avatar_leftfoot",
    "avatar_lefttoebase",
    "avatar_rightupleg",
    "avatar_rightleg",
    "avatar_rightfoot",
    "avatar_righttoebase",
];

#[derive(Clone, Debug)]
pub struct MovementPoseSample {
    pub rotations: [Option<Quat>; BONE_NAMES.len()],
    pub hips_offset: Vec3,
}

impl MovementPoseSample {
    pub fn from_wire(pose: MovementPose) -> Option<Self> {
        if pose.rotations.len() > BONE_NAMES.len() {
            return None;
        }
        let hips_offset = pose
            .hips_offset
            .map_or(Vec3::ZERO, |v| Vec3::new(v.x, v.y, v.z));
        // The stock armatures use centimetres under a 0.01-scale parent.
        if !hips_offset.is_finite() || hips_offset.length_squared() > 60.0_f32.powi(2) {
            return None;
        }

        let mut rotations = [None; BONE_NAMES.len()];
        for bone in pose.rotations {
            let index = usize::try_from(bone.bone).ok()?.checked_sub(1)?;
            let slot = rotations.get_mut(index)?;
            let q = bone.rotation?;
            let rotation = Quat::from_xyzw(q.x, q.y, q.z, q.w);
            if slot.is_some() || !(0.98..=1.02).contains(&rotation.length_squared()) {
                return None;
            }
            *slot = Some(rotation.normalize());
        }
        Some(Self {
            rotations,
            hips_offset,
        })
    }
}

/// A validated pose from the current local movement authority. Never replicated to peers.
#[derive(Component)]
pub struct LocalMovementPose(pub Arc<MovementPoseSample>);

#[cfg(test)]
mod tests {
    use super::*;
    use dcl_component::proto_components::{
        common::{Quaternion, Vector3},
        sdk::components::MovementBoneRotation,
    };

    fn rotation(bone: i32, w: f32) -> MovementBoneRotation {
        MovementBoneRotation {
            bone,
            rotation: Some(Quaternion { w, ..default() }),
        }
    }

    #[test]
    fn decodes_sparse_bones_and_a_bounded_hip_offset() {
        let pose = MovementPose {
            rotations: vec![rotation(22, 1.0), rotation(1, 0.999)],
            hips_offset: Some(Vector3 {
                x: 0.1,
                ..default()
            }),
        };
        let sample = MovementPoseSample::from_wire(pose).unwrap();
        assert_eq!(sample.rotations[0], Some(Quat::IDENTITY));
        assert_eq!(sample.rotations[1], None);
        assert_eq!(sample.rotations[21], Some(Quat::IDENTITY));
        assert_eq!(sample.hips_offset, Vec3::X * 0.1);
    }

    #[test]
    fn rejects_the_whole_sample_on_invalid_data() {
        for rotations in [
            vec![rotation(0, 1.0)],
            vec![rotation(23, 1.0)],
            vec![rotation(1, 1.0), rotation(1, 1.0)],
            vec![rotation(1, f32::NAN)],
            vec![rotation(1, 0.0)],
            vec![rotation(1, 1.0); 23],
        ] {
            assert!(MovementPoseSample::from_wire(MovementPose {
                rotations,
                ..default()
            })
            .is_none());
        }
        for x in [60.1, f32::INFINITY] {
            let hips_offset = Some(Vector3 { x, ..default() });
            assert!(MovementPoseSample::from_wire(MovementPose {
                hips_offset,
                ..default()
            })
            .is_none());
        }
    }
}
