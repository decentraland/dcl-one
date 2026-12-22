//! Posed mesh measurements shared by the avatar viewer and the Explorer camera.
use bevy::prelude::*;

/// The meshes under an avatar, measured where they are drawn this frame.
#[allow(clippy::type_complexity)]
#[derive(bevy::ecs::system::SystemParam)]
pub struct Surfaces<'w, 's> {
    meshes: Query<
        'w,
        's,
        (
            &'static GlobalTransform,
            &'static bevy::render::primitives::Aabb,
            &'static InheritedVisibility,
            Option<&'static bevy::render::mesh::skinning::SkinnedMesh>,
            &'static Mesh3d,
            Has<crate::AvatarBodyMesh>,
        ),
    >,
    joints: Query<'w, 's, &'static GlobalTransform>,
    children: Query<'w, 's, &'static Children>,
    mesh_assets: Res<'w, Assets<Mesh>>,
    bindposes: Res<'w, Assets<bevy::render::mesh::skinning::SkinnedMeshInverseBindposes>>,
}

impl Surfaces<'_, '_> {
    /// A skinned mesh's joint matrices in this frame's pose.
    fn matrices(
        &self,
        skin: &bevy::render::mesh::skinning::SkinnedMesh,
        inverse: &bevy::render::mesh::skinning::SkinnedMeshInverseBindposes,
    ) -> Vec<Mat4> {
        skin.joints
            .iter()
            .zip(inverse.iter())
            .map(|(joint, inverse)| {
                self.joints
                    .get(*joint)
                    .map(|joint| joint.compute_matrix() * *inverse)
                    .unwrap_or(Mat4::ZERO)
            })
            .collect()
    }

    /// `count` points on the visible skinned surfaces under `root`, in this frame's pose: random
    /// vertices, each mesh as likely as its share of them. `random` returns 0..1.
    pub fn sample(
        &self,
        root: Entity,
        count: usize,
        random: &mut impl FnMut() -> f32,
        out: &mut impl FnMut(Vec3),
    ) {
        if count == 0 {
            return;
        }
        // each source with the running vertex total it ends at
        let mut sources = Vec::new();
        let mut total = 0;
        for entity in self.children.iter_descendants(root) {
            let Ok((_, _, visible, Some(skin), mesh, _)) = self.meshes.get(entity) else {
                continue;
            };
            let (Some(data), Some(inverse)) = (
                self.mesh_assets.get(&mesh.0),
                self.bindposes.get(&skin.inverse_bindposes),
            ) else {
                continue;
            };
            let vertices = data.count_vertices();
            if !visible.get() || vertices == 0 {
                continue;
            }
            total += vertices;
            sources.push((data, self.matrices(skin, inverse), total));
        }
        if total == 0 {
            return;
        }
        for _ in 0..count {
            let pick = ((random() * total as f32) as usize).min(total - 1);
            let (data, matrices, end) = &sources[sources.partition_point(|s| s.2 <= pick)];
            let index = pick + data.count_vertices() - end;
            if let Some(point) = skin_vertex(data, matrices, index) {
                out(point);
            }
        }
    }

    /// Where an avatar's root is.
    pub fn origin(&self, root: Entity) -> Vec3 {
        self.joints
            .get(root)
            .map(|t| t.translation())
            .unwrap_or(Vec3::ZERO)
    }

    /// Grows a box by every visible mesh under `root` (its base body too, with `with_body`):
    /// skinned meshes by their vertices in this frame's pose, the rest by their bounds' corners.
    pub fn measure(&self, root: Entity, with_body: bool, grow: &mut impl FnMut(Vec3)) {
        self.visit(root, with_body, false, grow);
    }

    fn visit(
        &self,
        root: Entity,
        with_body: bool,
        rigid_vertices: bool,
        grow: &mut impl FnMut(Vec3),
    ) {
        for entity in self.children.iter_descendants(root) {
            let Ok((transform, aabb, visible, skin, mesh, body)) = self.meshes.get(entity) else {
                continue;
            };
            if !visible.get() || (body && !with_body) {
                continue;
            }
            if let Some(skin) = skin {
                // a skinned mesh's box is its rest pose in the space it was bound in: skin the
                // vertices on the CPU instead, as the GPU will draw them in this pose
                let skinned = self
                    .mesh_assets
                    .get(&mesh.0)
                    .zip(self.bindposes.get(&skin.inverse_bindposes))
                    .map(|(data, inverse)| skin_points(data, &self.matrices(skin, inverse), grow))
                    .unwrap_or(false);
                if !skinned {
                    // no vertex data to skin: the skeleton, with a margin for the surface around it
                    const MARGIN: f32 = 0.35;
                    for joint in &skin.joints {
                        if let Ok(joint) = self.joints.get(*joint) {
                            let at = joint.translation();
                            grow(at - Vec3::splat(MARGIN));
                            grow(at + Vec3::splat(MARGIN));
                        }
                    }
                }
                continue;
            }
            // Fit needs the swept radius of the actual vertices. Empty box corners can
            // shrink the preview, especially for diagonal wings. The viewer uses boxes
            // for its multi-pose measurements to avoid scanning rigid meshes every pose.
            if rigid_vertices {
                if let Some(bevy::render::mesh::VertexAttributeValues::Float32x3(vertices)) = self
                    .mesh_assets
                    .get(&mesh.0)
                    .and_then(|mesh| mesh.attribute(Mesh::ATTRIBUTE_POSITION))
                {
                    for &point in vertices {
                        grow(transform.transform_point(Vec3::from(point)));
                    }
                    continue;
                }
            }
            let (centre, half) = (Vec3::from(aabb.center), Vec3::from(aabb.half_extents));
            for corner in 0..8 {
                let sign = Vec3::new(
                    if corner & 1 == 0 { -1.0 } else { 1.0 },
                    if corner & 2 == 0 { -1.0 } else { 1.0 },
                    if corner & 4 == 0 { -1.0 } else { 1.0 },
                );
                // in the world, where the camera's target is
                grow(transform.transform_point(centre + half * sign));
            }
        }
    }
}

/// Grows a box by where a skinned mesh's vertices are in this frame's pose: each vertex blended
/// by its joints' weights, as the GPU skins it. False when the mesh carries no skinning data.
fn skin_points(mesh: &Mesh, matrices: &[Mat4], grow: &mut impl FnMut(Vec3)) -> bool {
    use bevy::render::mesh::VertexAttributeValues as Values;
    let (
        Some(Values::Float32x3(positions)),
        Some(Values::Uint16x4(indices)),
        Some(Values::Float32x4(weights)),
    ) = (
        mesh.attribute(Mesh::ATTRIBUTE_POSITION),
        mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX),
        mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT),
    )
    else {
        return false;
    };
    for ((position, index), weight) in positions.iter().zip(indices).zip(weights) {
        grow(blend(matrices, index, weight).transform_point3(Vec3::from(*position)));
    }
    true
}

/// One vertex of a skinned mesh, where the GPU draws it in this pose.
fn skin_vertex(mesh: &Mesh, matrices: &[Mat4], vertex: usize) -> Option<Vec3> {
    use bevy::render::mesh::VertexAttributeValues as Values;
    let (
        Some(Values::Float32x3(positions)),
        Some(Values::Uint16x4(indices)),
        Some(Values::Float32x4(weights)),
    ) = (
        mesh.attribute(Mesh::ATTRIBUTE_POSITION),
        mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX),
        mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT),
    )
    else {
        return None;
    };
    let matrix = blend(matrices, indices.get(vertex)?, weights.get(vertex)?);
    Some(matrix.transform_point3(Vec3::from(*positions.get(vertex)?)))
}

/// A vertex's skinning matrix: its joints' matrices by their weights.
fn blend(matrices: &[Mat4], index: &[u16; 4], weight: &[f32; 4]) -> Mat4 {
    let mut blended = Mat4::ZERO;
    for k in 0..4 {
        if weight[k] > 0.0 {
            if let Some(matrix) = matrices.get(index[k] as usize) {
                blended += *matrix * weight[k];
            }
        }
    }
    blended
}

#[cfg(feature = "explorer")]
pub(crate) fn answer_turn_bounds(
    mut requests: EventReader<system_bridge::SystemApi>,
    scenes: Query<
        &scene_runner::renderer_context::RendererSceneContext,
        With<scene_runner::initialize_scene::SuperUserScene>,
    >,
    avatars: Query<
        (&GlobalTransform, &Children),
        (With<crate::AvatarShape>, Without<crate::PreviousAvatar>),
    >,
    processed: Query<(), With<crate::AvatarProcessed>>,
    surfaces: Surfaces,
) {
    for event in requests.read() {
        let system_bridge::SystemApi::GetAvatarTurnBounds {
            entity,
            pitch_degrees,
            reply,
        } = event
        else {
            continue;
        };
        let measure = || {
            let scene = scenes.single().ok()?;
            let avatar =
                scene.bevy_entity(dcl_component::SceneEntityId::from_proto_u32(*entity))?;
            let (pivot, children) = avatars.get(avatar).ok()?;
            // Only the active build contains the body and its wearables. The scene's
            // other children, including labels and attached objects, are not part of it.
            let build = children.iter().find(|child| processed.contains(*child))?;
            let mut bounds = Turn::new(*pitch_degrees);
            let origin = pivot.translation();
            surfaces.visit(build, true, true, &mut |point| {
                bounds.include(point - origin)
            });
            bounds.finish()
        };
        reply.send(measure());
    }
}

#[cfg(feature = "explorer")]
struct Turn {
    sin: f32,
    cos: f32,
    bounds: system_bridge::AvatarTurnBounds,
}

#[cfg(feature = "explorer")]
impl Turn {
    fn new(pitch_degrees: f32) -> Self {
        let (sin, cos) = pitch_degrees.to_radians().sin_cos();
        Self {
            sin: sin.abs(),
            cos,
            bounds: system_bridge::AvatarTurnBounds {
                radius: 0.,
                top: f32::NEG_INFINITY,
                bottom: f32::INFINITY,
            },
        }
    }

    // A vertex sweeps a circle about the avatar's pivot. At either end of its
    // depth range the pitched camera sees its highest or lowest projection.
    fn include(&mut self, point: Vec3) {
        let radius = point.xz().length();
        let height = point.y * self.cos;
        let rise = radius * self.sin;
        self.bounds.radius = self.bounds.radius.max(radius);
        self.bounds.top = self.bounds.top.max(height + rise);
        self.bounds.bottom = self.bounds.bottom.min(height - rise);
    }

    fn finish(self) -> Option<system_bridge::AvatarTurnBounds> {
        let b = self.bounds;
        (b.radius.is_finite()
            && b.radius > 0.
            && b.top.is_finite()
            && b.bottom.is_finite()
            && b.top > b.bottom)
            .then_some(b)
    }
}

#[cfg(all(test, feature = "explorer"))]
mod tests {
    use super::*;
    #[test]
    fn projection_covers_the_full_turn_and_is_independent_of_starting_angle() {
        let pitch = 12_f32.to_radians();
        let mut turn = Turn::new(12.);
        turn.include(Vec3::new(3., 2., -4.));
        let b = turn.finish().unwrap();
        assert_eq!(b.radius, 5.);
        for angle in 0..360 {
            let theta = (angle as f32).to_radians();
            let p = Quat::from_rotation_y(theta) * Vec3::new(3., 2., -4.);
            let y = p.y * pitch.cos() + p.z * pitch.sin();
            assert!(p.x.abs() <= b.radius + 1e-5 && y <= b.top + 1e-5 && y >= b.bottom - 1e-5);
            let mut other = Turn::new(12.);
            other.include(p);
            let rotated = other.finish().unwrap();
            assert!((rotated.radius - b.radius).abs() < 1e-5 && (rotated.top - b.top).abs() < 1e-5);
        }
    }

    #[test]
    fn no_drawable_points_has_no_fit() {
        assert!(Turn::new(12.).finish().is_none());
    }
}
