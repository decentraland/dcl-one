//! Screen-relative renderer groups. Levels run from most to least detailed.
use crate::structs::PLAYER_CAMERA_FOV;
use bevy::prelude::*;

/// Middle of the reference quality presets (0.75, 1, 1.25). Measuring with
/// the player reference FOV cancels the effect of zoom on switch distances.
pub const DEFAULT_LOD_BIAS: f32 = 1.0;

/// Apparent height at unit distance. Divide by distance for the screen fraction,
/// or by the threshold to get the switch distance.
pub fn projected_size(size: f32, fov: f32, bias: f32) -> f32 {
    size * 0.5 * bias / (fov * 0.5).tan()
}

pub fn screen_height(size: f32, distance: f32, fov: f32, bias: f32) -> f32 {
    height_at(projected_size(size, fov, bias), distance)
}

/// Distance at which a projected size reaches a screen-height cutoff.
/// Dividing a positive projection by +0.0 gives an infinite switch distance.
#[inline]
pub fn switch_distance(projected: f32, cutoff: f32) -> f32 {
    projected / cutoff
}

/// A reversal can cross either edge of a switch's hysteresis band.
/// Trees pass `None` to keep the margin multiplication out of the per-instance loop.
/// Callers apply their own rounding allowance or cell tolerance to the gap.
pub fn nearest_boundary(
    distance: f32,
    switches: impl IntoIterator<Item = f32>,
    margin: Option<LodHysteresis>,
) -> f32 {
    switches
        .into_iter()
        .map(|switch| {
            let gap = (distance - switch).abs();
            match margin {
                Some(margin) => (gap - margin.half_width(switch)).abs(),
                None => gap,
            }
        })
        .fold(f32::INFINITY, f32::min)
}

fn height_at(projected: f32, distance: f32) -> f32 {
    if distance == 0. {
        f32::MAX
    } else {
        projected / distance
    }
}

/// The finer level owns equality. Falling below every threshold means culled.
pub fn level_index(height: f32, thresholds: impl IntoIterator<Item = f32>) -> usize {
    thresholds
        .into_iter()
        .take_while(|&cut| height < cut)
        .count()
}

/// The last level's threshold is the cull boundary. Zero keeps it at all distances.
#[derive(Clone, Debug, Reflect)]
pub struct Lod {
    pub screen_relative_transition_height: f32,
    pub renderers: Vec<Entity>,
}

impl Lod {
    pub fn new(height: f32, renderers: impl IntoIterator<Item = Entity>) -> Self {
        Self {
            screen_relative_transition_height: height,
            renderers: renderers.into_iter().collect(),
        }
    }
}

/// Attach to the object root. Each renderer is a dedicated mesh entity, owned by
/// one group. The same renderer can occur in several levels of that group.
/// Renderer entities must exist when the group binds. Meshes and materials
/// can arrive later. Replace the listed entity ID if a renderer is respawned.
/// While bound, the group owns renderer visibility. Hide the object on an
/// ancestor so a level change cannot undo a hide on an already hidden member.
/// Editing membership at an active level resets its fade, even if only one
/// renderer leaves. A missing or already claimed renderer at that level
/// causes the same reset on every edit until the owner fixes the list.
#[derive(Component, Clone, Debug, Reflect)]
#[reflect(Component)]
#[require(Transform, Visibility, LodState)]
pub struct LodGroup {
    pub levels: Vec<Lod>,
    pub size: f32,
    pub local_reference_point: Vec3,
    pub enabled: bool,
    pub forced_level: Option<usize>,
    /// Override the player camera. An unavailable override falls back to the player.
    pub camera: Option<Entity>,
    /// Use the same reference as landscape objects. Set to None to follow camera zoom.
    pub reference_fov: Option<f32>,
    /// Overrides for objects that don't use the shared quality settings.
    pub bias: Option<f32>,
    pub fade_seconds: Option<f32>,
}

/// Fraction of each switch distance on either side in which the current target holds.
/// Keep this separate so adjusting the margin never rebinds the group's renderers.
#[derive(Component, Clone, Copy, Default, Debug, PartialEq)]
pub struct LodHysteresis(pub f32);

impl LodHysteresis {
    /// Half the hold band around a switch distance, in world units.
    pub fn half_width(self, switch: f32) -> f32 {
        switch * self.0
    }

    pub fn valid(self) -> bool {
        (0.0..1.0).contains(&self.0)
    }
}

#[derive(Resource, Debug, Reflect)]
#[reflect(Resource)]
pub struct LodSettings {
    pub bias: f32,
    pub cross_fade_animation_duration: f32,
}

impl Default for LodSettings {
    fn default() -> Self {
        Self {
            bias: DEFAULT_LOD_BIAS,
            cross_fade_animation_duration: 0.5,
        }
    }
}

impl LodGroup {
    pub fn new(size: f32, levels: impl IntoIterator<Item = Lod>) -> Self {
        Self {
            levels: levels.into_iter().collect(),
            size,
            local_reference_point: Vec3::ZERO,
            enabled: true,
            forced_level: None,
            camera: None,
            reference_fov: Some(PLAYER_CAMERA_FOV),
            bias: None,
            fade_seconds: None,
        }
    }

    pub fn valid(&self, settings: &LodSettings) -> bool {
        let mut previous = f32::INFINITY;
        let duration = self
            .fade_seconds
            .unwrap_or(settings.cross_fade_animation_duration);
        !self.levels.is_empty()
            && duration.is_finite()
            && duration >= 0.
            && self
                .reference_fov
                .is_none_or(|fov| fov > 0. && fov < std::f32::consts::PI)
            && self.local_reference_point.is_finite()
            && [self.size, self.bias.unwrap_or(settings.bias)]
                .into_iter()
                .all(|x| x.is_finite() && x > 0.)
            && self.forced_level.is_none_or(|i| i < self.levels.len())
            && self.levels.iter().all(|level| {
                let height = level.screen_relative_transition_height;
                let valid = (0.0..=1.0).contains(&height) && height < previous;
                previous = height;
                valid
            })
    }

    /// Screen fraction and a conservative camera travel distance before the
    /// next possible level change. Motion in any direction can change the
    /// distance to the object by at most the distance the camera moved.
    pub fn measure(
        &self,
        root: &GlobalTransform,
        camera: &GlobalTransform,
        projection: &Projection,
        settings: &LodSettings,
    ) -> Option<(f32, f32)> {
        self.measure_with_hysteresis(root, camera, projection, settings, default())
    }

    /// Use the group's fixed reference angle when selection is independent of zoom.
    pub fn effective_fov(&self, camera_fov: f32) -> f32 {
        self.reference_fov.unwrap_or(camera_fov)
    }

    fn scaled_size_and_bias(&self, root: &GlobalTransform, settings: &LodSettings) -> (f32, f32) {
        let size = self.size * root.scale().abs().max_element();
        (size, self.bias.unwrap_or(settings.bias))
    }

    /// Return the camera distance, screen fraction and positive-cutoff boundaries
    /// used by the selector. Diagnostics can inspect those same boundaries.
    pub fn perspective_measurement(
        &self,
        root: &GlobalTransform,
        origin: Vec3,
        effective_fov: f32,
        settings: &LodSettings,
    ) -> Option<(f32, f32, impl Iterator<Item = f32> + '_)> {
        let distance = origin.distance(root.transform_point(self.local_reference_point));
        let (size, bias) = self.scaled_size_and_bias(root, settings);
        if !size.is_finite() || !distance.is_finite() {
            return None;
        }
        let projected = projected_size(size, effective_fov, bias);
        let switches = self
            .levels
            .iter()
            .map(|l| l.screen_relative_transition_height)
            .filter(|cut| *cut > 0.)
            .map(move |cut| switch_distance(projected, cut));
        Some((distance, height_at(projected, distance), switches))
    }

    pub fn measure_with_hysteresis(
        &self,
        root: &GlobalTransform,
        camera: &GlobalTransform,
        projection: &Projection,
        settings: &LodSettings,
        margin: LodHysteresis,
    ) -> Option<(f32, f32)> {
        let (height, radius) = match projection {
            Projection::Perspective(p) => {
                let (distance, height, switches) = self.perspective_measurement(
                    root,
                    camera.translation(),
                    self.effective_fov(p.fov),
                    settings,
                )?;
                let gap = nearest_boundary(distance, switches, Some(margin));
                // Allow for rounding at the boundary. At equality any movement matters.
                (height, (gap - 4. * distance * f32::EPSILON).max(0.))
            }
            Projection::Orthographic(p) if p.area.height() > 0. => {
                let (size, bias) = self.scaled_size_and_bias(root, settings);
                (size * bias / p.area.height(), f32::INFINITY)
            }
            _ => return None,
        };
        height.is_finite().then_some((height, radius))
    }

    pub fn select(&self, height: f32) -> usize {
        self.select_from(height, None, default())
    }

    /// At a boundary distance D, leave the finer level past D(1+h) and
    /// return at D(1-h). A new group has no previous target to hold.
    pub fn select_from(
        &self,
        height: f32,
        previous: Option<usize>,
        margin: LodHysteresis,
    ) -> usize {
        self.forced_level.unwrap_or_else(|| {
            level_index(
                height,
                self.levels.iter().enumerate().map(|(i, level)| {
                    let cut = level.screen_relative_transition_height;
                    match previous {
                        Some(old) if i < old => cut / (1. - margin.0),
                        Some(_) => cut / (1. + margin.0),
                        None => cut,
                    }
                }),
            )
        })
    }
}

/// Neighbours share the finer level's weight, including when the camera reverses.
#[derive(Component, Clone, Copy, Debug, Default, PartialEq, Reflect)]
#[reflect(Component)]
pub enum LodState {
    #[default]
    Inactive,
    /// An index equal to the level count is the culled state.
    Showing(usize),
    Fading {
        fine: usize,
        fine_weight: f32,
    },
}

impl LodState {
    /// Adjacent levels start at the previous weight and advance linearly.
    /// The shader keeps both endpoints just inside the fade on the crossing frame.
    pub fn advance(self, target: usize, step: f32) -> Self {
        match self {
            Self::Showing(old) if old.abs_diff(target) == 1 => Self::Fading {
                fine: old.min(target),
                fine_weight: if old < target { 1. } else { 0. },
            },
            Self::Fading { fine, fine_weight } if target == fine || target == fine + 1 => {
                let weight = fine_weight + if target == fine { step } else { -step };
                if (target == fine && weight >= 1.) || (target != fine && weight <= 0.) {
                    Self::Showing(target)
                } else {
                    Self::Fading {
                        fine,
                        fine_weight: weight,
                    }
                }
            }
            _ => Self::Showing(target),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inverse_projection_preserves_close_orbit_crossings_and_never_culls_at_zero() {
        let projected = projected_size(8., PLAYER_CAMERA_FOV, DEFAULT_LOD_BIAS);
        let cut = screen_height(8., 48., PLAYER_CAMERA_FOV, DEFAULT_LOD_BIAS);
        let switch = switch_distance(projected, cut);
        assert!((switch - 48.).abs() < 1e-5);
        assert_eq!(switch_distance(projected, 0.), f32::INFINITY);
        let margin = LodHysteresis(4.5 / 48.);
        for distance in [43.507, 52.493] {
            let gap = nearest_boundary(distance, [switch, 120.], Some(margin));
            assert!((gap - 0.007).abs() < 1e-5);
        }
        assert_eq!(nearest_boundary(100., [48., 120.], None), 20.);
        assert_eq!(nearest_boundary(100., [], None), f32::INFINITY);
        // Neither sign of zero defines a cull boundary for a group.
        for zero in [0., -0.] {
            let group = LodGroup::new(8., [Lod::new(zero, [])]);
            let (height, radius) = group
                .measure(
                    &GlobalTransform::IDENTITY,
                    &GlobalTransform::from_xyz(100., 0., 0.),
                    &Projection::Perspective(default()),
                    &LodSettings::default(),
                )
                .unwrap();
            assert_eq!(radius, f32::INFINITY);
            assert_eq!(group.select(height), 0);
        }
    }

    #[test]
    fn lod_screen_height_and_culling() {
        let settings = LodSettings::default();
        let mut group = LodGroup::new(2., [Lod::new(0.5, []), Lod::new(0.1, [])]);
        group.local_reference_point = Vec3::Z;
        let root = GlobalTransform::from_scale(Vec3::new(-2., 1., 1.));
        let camera = GlobalTransform::from_xyz(0., 0., 5.);
        let projection = Projection::Perspective(PerspectiveProjection {
            fov: std::f32::consts::FRAC_PI_2,
            ..default()
        });
        let fixed = group.measure(&root, &camera, &projection, &settings);
        assert_eq!(
            fixed,
            group.measure(
                &root,
                &camera,
                &Projection::Perspective(default()),
                &settings
            )
        );
        group.reference_fov = None;
        let (height, _) = group
            .measure(&root, &camera, &projection, &settings)
            .unwrap();
        assert!((height - 0.5).abs() < 1e-5);
        assert_eq!(group.select(0.5001), 0);
        assert_eq!(group.select(0.5), 0);
        assert_eq!(group.select(0.1), 1);
        assert_eq!(group.select(0.099), 2);
        group.bias = Some(2.);
        let ortho = Projection::Orthographic(OrthographicProjection {
            area: Rect::from_center_size(Vec2::ZERO, Vec2::splat(8.)),
            ..OrthographicProjection::default_3d()
        });
        assert_eq!(
            group.measure(&root, &camera, &ortho, &settings),
            Some((1., f32::INFINITY))
        );
        assert!(group.valid(&settings));
        group.levels[1].screen_relative_transition_height = 0.5;
        assert!(!group.valid(&settings));
        group.levels[1].screen_relative_transition_height = 0.;
        group.fade_seconds = Some(f32::NAN);
        assert!(!group.valid(&settings));
    }

    #[test]
    fn hysteresis_preserves_first_selection_and_bounds_cached_motion() {
        let mut group = LodGroup::new(2., [Lod::new(0.5, []), Lod::new(0.1, [])]);
        let settings = LodSettings::default();
        assert_eq!(group.select_from(0.49, Some(0), default()), 1);
        let margin = LodHysteresis(0.1);
        assert_eq!(group.select_from(0.49, None, margin), 1);
        assert_eq!(group.select_from(0.49, Some(0), margin), 0);
        assert_eq!(group.select_from(0.51, Some(1), margin), 1);
        assert_eq!(group.select_from(0.095, Some(1), margin), 1);
        assert_eq!(group.select_from(0.105, Some(2), margin), 2);
        assert_eq!(group.select_from(0.08, Some(0), margin), 2);
        assert_eq!(group.select_from(0.6, Some(2), margin), 0);

        // The nominal switch is at 2 m. A cached measurement at 2.15 m
        // must expire after another 5 cm, when leaving the band at 2.2 m.
        group.reference_fov = Some(std::f32::consts::FRAC_PI_2);
        let (_, radius) = group
            .measure_with_hysteresis(
                &GlobalTransform::IDENTITY,
                &GlobalTransform::from_xyz(0., 0., 2.15),
                &Projection::Perspective(default()),
                &settings,
                margin,
            )
            .unwrap();
        assert!((radius - 0.05).abs() < 1e-5);
        group.forced_level = Some(0);
        assert_eq!(group.select_from(0.08, Some(2), margin), 0);
        for invalid in [-0.01, 1., f32::NAN] {
            assert!(!LodHysteresis(invalid).valid());
        }
    }

    #[test]
    fn lod_animated_crossfade() {
        use LodState::*;
        let step = 0.125 / LodSettings::default().cross_fade_animation_duration;
        let crossing = Showing(0).advance(1, step);
        assert_eq!(
            crossing,
            Fading {
                fine: 0,
                fine_weight: 1.
            }
        );
        let partial = crossing.advance(1, step);
        assert_eq!(
            partial,
            Fading {
                fine: 0,
                fine_weight: 0.75
            }
        );
        assert_eq!(partial.advance(0, step), Showing(0));
        assert_eq!(
            partial.advance(1, step).advance(1, step).advance(1, step),
            Showing(1)
        );
        assert_eq!(Showing(0).advance(2, step), Showing(2));
        assert_eq!(partial.advance(2, step), Showing(2));
        assert_eq!(
            Showing(2).advance(1, step),
            Fading {
                fine: 1,
                fine_weight: 0.
            }
        );
    }
}
