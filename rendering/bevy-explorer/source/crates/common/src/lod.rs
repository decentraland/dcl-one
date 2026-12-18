//! Screen-relative renderer groups. Levels run from most to least detailed.
use bevy::prelude::*;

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
#[derive(Component, Clone, Debug, Reflect)]
#[reflect(Component)]
#[require(Transform, Visibility, LodState)]
pub struct LodGroup {
    pub levels: Vec<Lod>,
    pub size: f32,
    pub local_reference_point: Vec3,
    pub enabled: bool,
    pub forced_level: Option<usize>,
    /// Select a specific camera, or keep the finest detail any matching view needs.
    pub camera: Option<Entity>,
    /// Overrides for objects that don't use the shared quality settings.
    pub bias: Option<f32>,
    pub fade_seconds: Option<f32>,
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
            bias: 1.,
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
            bias: None,
            fade_seconds: None,
        }
    }

    pub fn valid(&self, settings: &LodSettings) -> bool {
        let mut previous = f32::INFINITY;
        !self.levels.is_empty()
            && self.local_reference_point.is_finite()
            && [
                self.size,
                self.bias.unwrap_or(settings.bias),
                self.fade_seconds
                    .unwrap_or(settings.cross_fade_animation_duration),
            ]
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

    pub fn relative_height(
        &self,
        root: &GlobalTransform,
        camera: &GlobalTransform,
        projection: &Projection,
        settings: &LodSettings,
    ) -> Option<f32> {
        let span = match projection {
            Projection::Perspective(p) => {
                let point = root.transform_point(self.local_reference_point);
                2. * camera.translation().distance(point) * (p.fov * 0.5).tan()
            }
            Projection::Orthographic(p) => p.area.height(),
            Projection::Custom(_) => return None,
        };
        let height =
            self.size * root.scale().abs().max_element() * self.bias.unwrap_or(settings.bias);
        if !height.is_finite() || !span.is_finite() || span < 0. {
            return None;
        }
        Some(if span == 0. { f32::MAX } else { height / span })
    }

    pub fn select(&self, height: f32) -> usize {
        self.forced_level.unwrap_or_else(|| {
            self.levels.partition_point(|level| {
                level.screen_relative_transition_height > 0.
                    && height <= level.screen_relative_transition_height
            })
        })
    }
}

/// The finer level has positive coverage. Its coarser neighbor uses the same
/// magnitude with a negative sign, even if the camera reverses.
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
    /// Only adjacent levels share a transition. Start with the old coverage
    /// for the crossing frame and advance linearly on subsequent frames.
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
        let height = group
            .relative_height(&root, &camera, &projection, &settings)
            .unwrap();
        assert!((height - 0.5).abs() < 1e-5);
        assert_eq!(group.select(0.5001), 0);
        assert_eq!(group.select(0.5), 1);
        assert_eq!(group.select(0.1), 2);
        group.bias = Some(2.);
        let ortho = Projection::Orthographic(OrthographicProjection {
            area: Rect::from_center_size(Vec2::ZERO, Vec2::splat(8.)),
            ..OrthographicProjection::default_3d()
        });
        assert_eq!(
            group.relative_height(&root, &camera, &ortho, &settings),
            Some(1.)
        );
        assert!(group.valid(&settings));
        group.levels[1].screen_relative_transition_height = 0.5;
        assert!(!group.valid(&settings));
        group.levels[1].screen_relative_transition_height = 0.;
        group.fade_seconds = Some(f32::NAN);
        assert!(!group.valid(&settings));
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
