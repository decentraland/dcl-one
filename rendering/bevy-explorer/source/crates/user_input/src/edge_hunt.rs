//! Measurement only, never merged: records each frame's physical button edges in arrival order,
//! what the scenes were sent for them and how the avatar moved (`input_manager::hunt`).

use std::fmt::Write;

use bevy::{
    diagnostic::FrameCount,
    input::{
        gamepad::GamepadButtonStateChangedEvent, keyboard::KeyboardInput, mouse::MouseButtonInput,
    },
    platform::time::Instant,
    prelude::*,
};
use common::{
    dynamics::landed,
    inputs::{Action, InputIdentifier, InputMap},
    structs::{AvatarDynamicState, PrimaryUser},
};
use dcl_component::proto_components::common::Vector3;
use input_manager::{hunt, InputManager, InputPriority};

use crate::avatar_movement::LastMovementStep;

pub(super) struct EdgeHuntPlugin;

impl Plugin for EdgeHuntPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<HitchThisFrame>()
            .insert_resource(FrameClock {
                start: Instant::now(),
                this_frame: 0.0,
                previous: 0.0,
            })
            .add_systems(First, start_frame)
            .add_systems(PreUpdate, artificial_hitch)
            .add_systems(Last, (publish_bindings, record_frame).chain());
    }
}

/// When this frame and the one before began, in milliseconds. `Time` holds the render world's
/// clock, which shows a long frame one frame late: the frame that gathered its input would look
/// short.
#[derive(Resource)]
struct FrameClock {
    start: Instant,
    this_frame: f64,
    previous: f64,
}

fn start_frame(mut clock: ResMut<FrameClock>) {
    clock.previous = clock.this_frame;
    clock.this_frame = clock.start.elapsed().as_secs_f64() * 1000.0;
}

#[derive(Resource, Default)]
struct HitchThisFrame(u32);

/// Keeps the engine busy, as a long frame does: the page's input events queue meanwhile.
fn artificial_hitch(mut hitch: ResMut<HitchThisFrame>) {
    hitch.0 = hunt::take_hitch();
    if hitch.0 == 0 {
        return;
    }
    let start = Instant::now();
    while start.elapsed().as_millis() < hitch.0 as u128 {
        std::hint::spin_loop();
    }
}

fn input_name(input: &InputIdentifier) -> Option<String> {
    match input {
        InputIdentifier::Key(key) => Some(format!("{key:?}")),
        InputIdentifier::Mouse(button) => Some(format!("Mouse{button:?}")),
        InputIdentifier::Gamepad(button) => Some(format!("Pad{button:?}")),
        InputIdentifier::Analog(..) => None,
    }
}

fn publish_bindings(map: Res<InputMap>) {
    if !map.is_changed() {
        return;
    }
    let mut text = String::from("{");
    for (action, inputs) in map.inputs.iter() {
        let Action::Scene(action) = action else {
            continue;
        };
        let names: Vec<String> = inputs.iter().filter_map(input_name).collect();
        if names.is_empty() {
            continue;
        }
        let comma = if text.len() == 1 { "" } else { "," };
        let _ = write!(text, r#"{comma}"{action:?}":{names:?}"#);
    }
    text.push('}');
    hunt::set_bindings(text);
}

fn planar(velocity: Option<Vector3>) -> f32 {
    velocity.map_or(-1.0, |v| v.x.hypot(v.z))
}

#[allow(clippy::too_many_arguments)]
fn record_frame(
    frame: Res<FrameCount>,
    clock: Res<FrameClock>,
    hitch: Res<HitchThisFrame>,
    map: Res<InputMap>,
    keys: Res<ButtonInput<KeyCode>>,
    mouse: Res<ButtonInput<MouseButton>>,
    pads: Query<&Gamepad>,
    input_manager: InputManager,
    mut key_events: EventReader<KeyboardInput>,
    mut mouse_events: EventReader<MouseButtonInput>,
    mut pad_events: EventReader<GamepadButtonStateChangedEvent>,
    step: Res<LastMovementStep>,
    player: Query<&AvatarDynamicState, With<PrimaryUser>>,
) {
    // a repeat is 2: it changes no key state
    let mut edges = String::new();
    let mut edge = |name: String, state: u8| {
        let comma = if edges.is_empty() { "" } else { "," };
        let _ = write!(edges, "{comma}[{name:?},{state}]");
    };
    for event in key_events.read() {
        let state = if event.repeat {
            2
        } else {
            event.state.is_pressed() as u8
        };
        edge(format!("{:?}", event.key_code), state);
    }
    for event in mouse_events.read() {
        edge(
            format!("Mouse{:?}", event.button),
            event.state.is_pressed() as u8,
        );
    }
    for event in pad_events.read() {
        edge(
            format!("Pad{:?}", event.button),
            event.state.is_pressed() as u8,
        );
    }

    // the inputs of scene actions that are down now, and those a HUD surface holds back
    let mut held: Vec<String> = Vec::new();
    let mut blocked: Vec<String> = Vec::new();
    for (action, inputs) in map.inputs.iter() {
        if !matches!(action, Action::Scene(_)) {
            continue;
        }
        for input in inputs {
            let down = match input {
                InputIdentifier::Key(key) => keys.pressed(*key),
                InputIdentifier::Mouse(button) => mouse.pressed(*button),
                InputIdentifier::Gamepad(button) => pads.iter().any(|pad| pad.pressed(*button)),
                InputIdentifier::Analog(..) => false,
            };
            let Some(name) = down.then(|| input_name(input)).flatten() else {
                continue;
            };
            if !input_manager.check_priority(input, InputPriority::Scene)
                && !blocked.contains(&name)
            {
                blocked.push(name.clone());
            }
            if !held.contains(&name) {
                held.push(name);
            }
        }
    }

    let (sent, scenes) = hunt::take_sent();
    let grounded = player
        .single()
        .is_ok_and(|dynamics| landed(dynamics.ground_height));
    hunt::push_line(format!(
        r#"{{"f":{},"t":{:.2},"dt":{:.2},"x":{},"e":[{edges}],"s":[{sent}],"n":{scenes},"h":{held:?},"b":{blocked:?},"v":[{:.2},{:.2}],"g":{}}}"#,
        frame.0,
        clock.this_frame,
        clock.this_frame - clock.previous,
        hitch.0,
        planar(step.requested_velocity),
        planar(step.actual_velocity),
        grounded as u8,
    ));
}
