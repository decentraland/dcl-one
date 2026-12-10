use bevy::{
    diagnostic::FrameCount,
    input::{gamepad::Gamepad, keyboard::KeyboardInput, ButtonInput},
    prelude::*,
    time::{Real, TimeUpdateStrategy, Virtual},
    window::PrimaryWindow,
    winit::{RawWinitWindowEvent, WinitWindows},
};
use common::{
    inputs::{
        Action, AxisIdentifier, CommonInputAction, InputDirection, InputIdentifier, InputMap,
    },
    latency_probe,
    same_frame_key::{WebKeyEdge, WebKeyFrame, WebKeyPhase},
    sets::SceneSets,
    structs::PreviewMode,
};
use input_manager::CumulativeAxisData;
use web_time::Instant;
use winit::{
    event::{ElementState, WindowEvent},
    keyboard::{KeyCode as NativeKey, PhysicalKey},
    window::WindowId,
};

pub(super) fn install(app: &mut App) {
    app.init_resource::<WebKeyFrame>().add_systems(
        Update,
        sample_keyboard
            .after(SceneSets::PostInit)
            .before(SceneSets::Input),
    );
}

type StampedKey = (u32, Instant, Instant);

struct LatePulse {
    frame: u32,
    window: WindowId,
    cutoff: Instant,
    down: StampedKey,
    up: StampedKey,
}

#[derive(Default)]
struct KeyHistory {
    held: bool,
    late: Option<LatePulse>,
}

fn timed_edge(key: StampedKey, start: Instant, step: f64, held_after: bool) -> Option<WebKeyEdge> {
    let (source_seq, lower, upper) = key;
    let offset_lo_secs = lower.checked_duration_since(start)?.as_secs_f64();
    let offset_hi_secs = upper.checked_duration_since(start)?.as_secs_f64();
    (offset_lo_secs <= offset_hi_secs
        && offset_hi_secs <= step
        && offset_hi_secs - offset_lo_secs <= 0.002)
        .then_some(WebKeyEdge {
            source_seq,
            held_after,
            offset_lo_secs,
            offset_hi_secs,
        })
}

fn mark_witness(witness: &WebKeyFrame) {
    for edge in witness.pulse_start.iter().chain(witness.edge.iter()) {
        latency_probe::mark(
            if edge.held_after {
                "WebWKeyboardDown"
            } else {
                "WebWKeyboardUp"
            },
            witness.frame,
            edge.source_seq,
            [
                witness.step_secs as f32,
                edge.offset_lo_secs as f32,
                edge.offset_hi_secs as f32,
            ],
        );
    }
}

fn sample_keyboard(
    mut witness: ResMut<WebKeyFrame>,
    frame: Res<FrameCount>,
    real: Res<Time<Real>>,
    virtual_time: Res<Time<Virtual>>,
    time: Res<Time>,
    strategy: Res<TimeUpdateStrategy>,
    preview: Res<PreviewMode>,
    primary: Query<Entity, With<PrimaryWindow>>,
    winit_windows: NonSend<WinitWindows>,
    mut raw: EventReader<RawWinitWindowEvent>,
    mut converted: EventReader<KeyboardInput>,
    keys: Res<ButtonInput<KeyCode>>,
    mut history: Local<KeyHistory>,
    input_map: Res<InputMap>,
    axes: Res<CumulativeAxisData>,
    gamepads: Query<(), With<Gamepad>>,
) {
    let held = keys.pressed(KeyCode::KeyW);
    let prior = std::mem::replace(&mut history.held, held);
    let late = history.late.take();
    let step = time.delta_secs_f64();
    *witness = WebKeyFrame {
        frame: frame.0,
        step_secs: step,
        edge: None,
        pulse_start: None,
        phase: WebKeyPhase::Current,
        reason: "no-edge",
    };

    let window = primary.single().ok();
    let raw_id = window.and_then(|entity| Some(winit_windows.get_window(entity)?.id()));
    // Both queues are fed by the same bevy_winit callback, in order. Match every W
    // in the proof window before accepting either a transition or one closed pulse.
    let mut focus_lost = false;
    let mut raw_keys = raw.read().filter_map(|row| match &row.event {
        WindowEvent::Focused(false) if Some(row.window_id) == raw_id => {
            focus_lost = true;
            None
        }
        WindowEvent::KeyboardInput {
            event,
            is_synthetic,
            ..
        } if Some(row.window_id) == raw_id
            && event.physical_key == PhysicalKey::Code(NativeKey::KeyW) =>
        {
            Some((event, *is_synthetic))
        }
        _ => None,
    });
    let first_raw = raw_keys.next();
    let second_raw = raw_keys.next();
    let extra_raw = raw_keys.count() != 0;
    let mut other_keyboard = false;
    let mut converted_keys = converted.read().filter(|event| {
        if Some(event.window) != window {
            return false;
        }
        let is_w = event.key_code == KeyCode::KeyW;
        other_keyboard |= !is_w;
        is_w
    });
    let first_converted = converted_keys.next();
    let second_converted = converted_keys.next();
    let extra_converted = converted_keys.count() != 0;
    let no_new_w = first_raw.is_none() && first_converted.is_none();
    if no_new_w && late.is_none() {
        return;
    }
    let reject = |witness: &mut WebKeyFrame, reason, id| {
        witness.reason = reason;
        latency_probe::mark(reason, frame.0, id, [step as f32, 0.0, 0.0]);
    };
    let active_preview = preview.is_preview && super::page_has_focus() && super::viewport_active();
    let default_forward = [
        InputIdentifier::Key(KeyCode::KeyW),
        InputIdentifier::Analog(AxisIdentifier::GamepadLeft, InputDirection::Up),
    ];
    let forward = Action::Scene(CommonInputAction::IaForward);
    let axis = AxisIdentifier::GamepadLeft;
    let up = InputDirection::Up;
    let exclusive_forward = input_map.inputs.get(&forward).map(Vec::as_slice)
        == Some(default_forward.as_slice())
        && gamepads.is_empty()
        && !axes.down(axis, up)
        && !axes.just_down(axis, up)
        && !axes.just_up(axis, up);
    let compatible_clock = matches!(*strategy, TimeUpdateStrategy::Automatic)
        && virtual_time.effective_speed_f64() == 1.0
        && time.delta() == virtual_time.delta()
        && time.delta() == real.delta()
        && step > 0.0
        && step <= 0.25;
    let start = real
        .last_update()
        .and_then(|end| end.checked_sub(real.delta()));
    if no_new_w {
        if let Some(late) = late {
            if compatible_clock
                && active_preview
                && exclusive_forward
                && !focus_lost
                && !other_keyboard
                && !prior
                && !held
                && !keys.just_pressed(KeyCode::KeyW)
                && !keys.just_released(KeyCode::KeyW)
                && late.frame.checked_add(1) == Some(frame.0)
                && Some(late.window) == raw_id
                && Some(late.cutoff) == start
            {
                if let (Some(first), Some(last)) = (
                    timed_edge(late.down, late.cutoff, step, true),
                    timed_edge(late.up, late.cutoff, step, false),
                ) {
                    witness.pulse_start = Some(first);
                    witness.edge = Some(last);
                    witness.phase = WebKeyPhase::Following;
                    witness.reason = "paired-keyboard-pulse-following";
                    mark_witness(&witness);
                    return;
                }
            }
            reject(&mut witness, "WebWFollowingIntervalRejected", late.up.0);
        }
        return;
    }
    let (Some((raw, false)), Some(converted), false, false) =
        (first_raw, first_converted, extra_raw, extra_converted)
    else {
        reject(&mut witness, "WebWPairMissingOrAmbiguous", 0);
        return;
    };
    let pulse_end = match (second_raw, second_converted) {
        (None, None) => None,
        (Some((raw, false)), Some(converted)) => Some((raw, converted)),
        _ => {
            reject(&mut witness, "WebWPairMissingOrAmbiguous", 0);
            return;
        }
    };
    let Some((source_seq, lower, upper)) = raw.diagnostic_web_key_timing() else {
        reject(&mut witness, "WebWUntrustedOrUncalibrated", 0);
        return;
    };
    let down = raw.state == ElementState::Pressed;
    if !active_preview {
        reject(&mut witness, "WebWNotActivePreview", source_seq);
        return;
    }
    if !exclusive_forward {
        reject(&mut witness, "WebWOtherForwardBinding", source_seq);
        return;
    }
    let matches = |raw: &winit::event::KeyEvent, converted: &KeyboardInput| {
        !converted.repeat
            && !raw.repeat
            && converted.state.is_pressed() == (raw.state == ElementState::Pressed)
            && converted.text == raw.text
    };
    let expected_transitions = if let Some((up, up_converted)) = pulse_end {
        down && up.state == ElementState::Released
            && matches(up, up_converted)
            && !prior
            && !held
            && !focus_lost
            && !other_keyboard
            && keys.just_pressed(KeyCode::KeyW)
            && keys.just_released(KeyCode::KeyW)
    } else {
        held == down
            && prior != held
            && keys.just_pressed(KeyCode::KeyW) == down
            && keys.just_released(KeyCode::KeyW) != down
    };
    if !matches(raw, converted) || !expected_transitions {
        reject(&mut witness, "WebWNotConsumed", source_seq);
        return;
    }
    let pulse_end = if let Some((up, _)) = pulse_end {
        let Some(timing) = up.diagnostic_web_key_timing() else {
            reject(&mut witness, "WebWUntrustedOrUncalibrated", 0);
            return;
        };
        Some(timing)
    } else {
        None
    };
    if let Some((up_seq, up_lo, up_hi)) = pulse_end {
        let signed_offset = |at: web_time::Instant| {
            start.map(|start| {
                at.checked_duration_since(start).map_or_else(
                    || -start.duration_since(at).as_secs_f64(),
                    |duration| duration.as_secs_f64(),
                )
            })
        };
        latency_probe::mark_detail(
            "WebWPulseWindow",
            frame.0,
            up_seq,
            [step as f32, 0.0, 0.0],
            serde_json::json!({
                "startEdge": source_seq,
                "downOffsets": [signed_offset(lower), signed_offset(upper)],
                "upOffsets": [signed_offset(up_lo), signed_offset(up_hi)],
                "realStep": real.delta_secs_f64(),
                "virtualStep": virtual_time.delta_secs_f64(),
            }),
        );
    }
    if !compatible_clock {
        reject(&mut witness, "WebWIncompatibleClock", source_seq);
        return;
    }
    let Some(start) = start else { return };
    let key = (source_seq, lower, upper);
    let Some(first) = timed_edge(key, start, step, down) else {
        reject(&mut witness, "WebWOutsideAppliedInterval", source_seq);
        if let (Some(up), Some(cutoff), Some(window)) = (pulse_end, real.last_update(), raw_id) {
            if lower > cutoff && upper < up.1 && source_seq < up.0 {
                if let (Some(first), Some(last)) = (
                    timed_edge(key, cutoff, 0.25, true),
                    timed_edge(up, cutoff, 0.25, false),
                ) {
                    history.late = Some(LatePulse {
                        frame: frame.0,
                        window,
                        cutoff,
                        down: key,
                        up,
                    });
                    witness.pulse_start = Some(first);
                    witness.edge = Some(last);
                    witness.phase = WebKeyPhase::AfterCutoff;
                }
            }
        }
        return;
    };
    if let Some((up_seq, lower, upper)) = pulse_end {
        let Some(last) = timed_edge((up_seq, lower, upper), start, step, false) else {
            reject(&mut witness, "WebWOutsideAppliedInterval", up_seq);
            return;
        };
        if first.source_seq >= last.source_seq || first.offset_hi_secs >= last.offset_lo_secs {
            reject(&mut witness, "WebWPulseOverlappingOrReversed", up_seq);
            return;
        }
        witness.pulse_start = Some(first);
        witness.edge = Some(last);
        witness.reason = "paired-keyboard-pulse";
    } else {
        witness.edge = Some(first);
        witness.reason = "paired-keyboard";
    }
    mark_witness(&witness);
}
