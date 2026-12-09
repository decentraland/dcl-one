//! Local Web experiment: remove the movement reply dependency for flat W/release only.
use super::{ActivePlayerComponent, AvatarMovement, CollisionPush};
use bevy::{diagnostic::FrameCount, ecs::system::SystemParam, prelude::*};
use bevy_console::ConsoleCommand;
use common::{
    inputs::CommonInputAction,
    structs::{LocomotionSpeeds, PlayerModifiers, PrimaryUser},
};
use console::DoAddConsoleCommand;
use input_manager::{InputManager, InputPriority};
use scene_runner::{
    renderer_context::RendererSceneContext, update_world::avatar_modifier_area::InputModifier,
};
use serde_json::{json, Value};

const MAX_SAMPLES: usize = 512;
const JOG_SPEED: f64 = 8.0;

// Scalar restriction of the pinned SDK model's grounded forward axis. The other axis,
// pushes and vertical movement are zero in the experiment's admissible fixture.
#[derive(Default)]
struct FlatController {
    previous_input: bool,
    previous_frame_time: f64,
    hold_weight: f64,
    speed: f64,
    damping_rate: f64,
}

impl FlatController {
    fn advance(&mut self, input: bool, frame_time: f32) -> f32 {
        // The scene's start-of-frame clock has exactly one previous movement step when
        // there is a dispatch per frame. Use its f32 wire time, then TS number arithmetic.
        let frame = f64::from(frame_time).clamp(0.0, 0.25);
        let previous = if self.previous_frame_time > 0.0 {
            self.previous_frame_time
        } else {
            frame
        };
        let tick = (previous + frame - self.previous_frame_time).max(0.0);
        let steps = if tick > 1e-9 {
            if frame > 0.0 {
                (tick / frame).round().clamp(1.0, 16.0) as u32
            } else {
                1
            }
        } else {
            0
        };
        for _ in 0..steps {
            self.step(tick / f64::from(steps));
        }
        self.previous_input = input;
        self.previous_frame_time = frame;
        if self.speed < 0.01 {
            0.0
        } else {
            self.speed as f32
        }
    }

    fn step(&mut self, dt: f64) {
        let weight = self.hold_weight;
        if self.previous_input {
            self.hold_weight = (weight + dt / 0.5).min(1.0);
            let scaled = ((0.5 * (weight + self.hold_weight) - 0.1) / (0.9 - 0.1)).clamp(0.0, 1.0);
            let acceleration = 20.0 + 5.0 * (scaled * scaled * (3.0 - 2.0 * scaled));
            self.speed = (self.speed + acceleration * dt).min(JOG_SPEED);
        } else {
            self.hold_weight = (weight - dt / 0.5).max(0.0);
            // Pinned settings.dampTimeGround=0, clamped to 0.0001 by smoothDamp.
            let omega = 2.0 / 0.0001;
            let x = omega * dt;
            let e = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x);
            let temp = (self.damping_rate + omega * self.speed) * dt;
            let out = (self.speed + temp) * e;
            let rate = (self.damping_rate - omega * temp) * e;
            if out <= 0.0 {
                self.speed = 0.0;
                self.damping_rate = 0.0;
            } else {
                self.speed = out;
                self.damping_rate = rate;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
enum Mode {
    Scene,
    Engine,
    Read,
    Off,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Self::Scene => "scene",
            Self::Engine => "engine",
            Self::Read => "read",
            Self::Off => "off",
        }
    }
}

#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/movement_flat_trial")]
struct TrialCommand {
    #[arg(value_enum)]
    mode: Mode,
    /// Entity hash of the bundled movement controller, required to arm.
    scene_hash: Option<String>,
}

#[derive(Resource, Default)]
pub(super) struct Trial(Option<Run>);

struct Run {
    mode: Mode,
    scene: Entity,
    scene_hash: String,
    controller: FlatController,
    origin: Vec3,
    forward: Vec3,
    warmup_seconds: f64,
    stop: Option<&'static str>,
    samples: Vec<Sample>,
}

struct Sample {
    frame: u32,
    dt: f32,
    held_forward: bool,
    scene_reply_frame: u32,
    same_frame_reply: bool,
    scene_velocity: Vec3,
    engine_velocity: Vec3,
    requested: Vec3,
    before: Vec3,
    after: Vec3,
}

impl Sample {
    fn json(&self) -> Value {
        json!({
            "frame": self.frame, "dt": self.dt, "w": self.held_forward,
            "reply_frame": self.scene_reply_frame, "same_frame_reply": self.same_frame_reply,
            "scene_velocity": self.scene_velocity.to_array(), "engine_velocity": self.engine_velocity.to_array(),
            "requested": self.requested.to_array(), "before": self.before.to_array(), "after": self.after.to_array(),
        })
    }
}

pub(super) fn register(app: &mut App) {
    app.init_resource::<Trial>()
        .add_preview_console_command::<TrialCommand, _>(command);
}

fn command(
    mut console: ConsoleCommand<TrialCommand>,
    mut trial: ResMut<Trial>,
    player: Query<(&Transform, &ActivePlayerComponent<AvatarMovement>), With<PrimaryUser>>,
    scenes: Query<&RendererSceneContext>,
) {
    let Some(Ok(args)) = console.take() else {
        return;
    };
    if matches!(args.mode, Mode::Read | Mode::Off) {
        if args.mode == Mode::Off {
            if let Some(run) = trial.0.as_mut() {
                run.stop.get_or_insert("stopped");
            }
        }
        let report = trial.0.as_ref().map(|run| {
            json!({
                "mode": run.mode.name(), "scene_hash": run.scene_hash, "armed": run.stop.is_none(),
                "ready": run.warmup_seconds >= 0.75 && run.stop.is_none(), "stop": run.stop,
                "samples": run.samples.iter().map(Sample::json).collect::<Vec<_>>(),
            })
        });
        console.reply_ok(json!({ "trial": report }).to_string());
        return;
    }

    let Some((pose, movement, context, forward, expected)) = (|| {
        let expected = args.scene_hash?;
        let (pose, movement) = player.single().ok()?;
        let context = scenes.get(movement.scene()).ok()?;
        let forward = forward(context)?;
        Some((pose, movement, context, forward, expected))
    })() else {
        console.reply_failed("Expected a settled avatar, active portable and its entity hash.");
        return;
    };
    if !context.is_portable
        || context.hash.as_ref() != expected
        || movement.component.velocity.length_squared() > 0.0001
    {
        console.reply_failed(
            "The requested portable must own movement and the avatar must be stationary.",
        );
        return;
    }

    trial.0 = Some(Run {
        mode: args.mode,
        scene: movement.scene(),
        scene_hash: expected,
        controller: FlatController::default(),
        origin: pose.translation,
        forward,
        warmup_seconds: 0.0,
        stop: None,
        samples: Vec::with_capacity(MAX_SAMPLES),
    });
    console.reply_ok("Flat trial armed. Keep W released for a 750 ms warm-up.");
}

fn forward(context: &RendererSceneContext) -> Option<Vec3> {
    let camera = context.last_sent_camera_transform?;
    let direction = *camera.forward() * Vec3::new(1.0, 0.0, 1.0);
    direction.try_normalize()
}

#[derive(SystemParam)]
pub(crate) struct TrialInputs<'w, 's> {
    trial: ResMut<'w, Trial>,
    input: InputManager<'w, 's>,
    frame: Res<'w, FrameCount>,
    collision_push: Res<'w, CollisionPush>,
    scenes: Query<'w, 's, &'static RendererSceneContext>,
    players: Query<
        'w,
        's,
        (
            &'static LocomotionSpeeds,
            Option<&'static PlayerModifiers>,
            Option<&'static ActivePlayerComponent<InputModifier>>,
        ),
        With<PrimaryUser>,
    >,
}

pub(super) struct TrialStep<'a> {
    pub movement: &'a ActivePlayerComponent<AvatarMovement>,
    pub frame_time: f32,
    pub now: f64,
    pub requested: Vec3,
    pub position: Vec3,
    pub ground_height: f32,
    pub suppressed: bool,
    pub pushed: bool,
}

impl TrialInputs<'_, '_> {
    pub(super) fn requested(&mut self, step: TrialStep<'_>) -> Vec3 {
        let Some(run) = self.trial.0.as_mut().filter(|run| run.stop.is_none()) else {
            return step.requested;
        };
        let floor = (step.position.y - run.origin.y).abs() <= 0.01
            && step.ground_height.abs() <= 0.025
            && step.requested.y.abs() <= 0.01;
        let within_radius = (step.position - run.origin).length_squared() <= 30.0 * 30.0;
        let supported_actions = [
            CommonInputAction::IaBackward,
            CommonInputAction::IaLeft,
            CommonInputAction::IaRight,
            CommonInputAction::IaWalk,
            CommonInputAction::IaModifier,
            CommonInputAction::IaJump,
        ]
        .into_iter()
        .all(|action| !self.input.is_down(action, InputPriority::Scene));
        let supported_player = self
            .players
            .single()
            .is_ok_and(|(speeds, areas, modifier)| {
                speeds.jog == JOG_SPEED as f32
                    && areas.is_none_or(|areas| areas.locomotion_scenes.is_empty())
                    && modifier.is_none_or(|modifier| modifier.component.0.is_none())
            });
        let context = self.scenes.get(step.movement.scene()).ok();
        let failure = if context.is_none_or(|scene| {
            step.movement.scene() != run.scene || scene.hash.as_ref() != run.scene_hash
        }) {
            Some("controller changed")
        } else if step.suppressed
            || step.pushed
            || self.collision_push.0 != Vec3::ZERO
            || !supported_player
        {
            Some("override, modifier or impulse")
        } else if !floor || !within_radius || !supported_actions {
            Some("outside flat W fixture")
        } else if context
            .and_then(forward)
            .is_none_or(|forward| forward.distance_squared(run.forward) > 1e-6)
        {
            Some("camera heading changed")
        } else if run.samples.len() >= MAX_SAMPLES {
            Some("sample buffer full")
        } else if !step.frame_time.is_finite() || !(0.0..=0.1).contains(&step.frame_time) {
            Some("outside supported frame duration")
        } else {
            None
        };
        if let Some(reason) = failure {
            run.stop = Some(reason);
            return step.requested;
        }

        let held_forward = self
            .input
            .is_down(CommonInputAction::IaForward, InputPriority::Scene);
        if run.warmup_seconds < 0.75 {
            if held_forward || step.requested.length_squared() > 0.0001 {
                run.stop = Some("movement during warm-up");
                return step.requested;
            }
            run.warmup_seconds += f64::from(step.frame_time);
        }
        let speed = run.controller.advance(held_forward, step.frame_time);
        let engine_velocity = run.forward * speed + Vec3::Y * step.requested.y;
        let requested = if run.mode == Mode::Engine {
            engine_velocity
        } else {
            step.requested
        };
        let context = context.expect("trial validated active scene");
        run.samples.push(Sample {
            frame: self.frame.0,
            dt: step.frame_time,
            held_forward,
            scene_reply_frame: context.last_update_frame,
            same_frame_reply: context.last_update_frame == self.frame.0
                && context.last_sent == step.now,
            scene_velocity: step.requested,
            engine_velocity,
            requested,
            before: step.position,
            after: step.position,
        });
        requested
    }

    pub(super) fn position_after(&mut self, position: Vec3) {
        if let Some(sample) = self.trial.0.as_mut().and_then(|run| run.samples.last_mut()) {
            if sample.frame == self.frame.0 {
                sample.after = position;
            }
        }
    }
}
