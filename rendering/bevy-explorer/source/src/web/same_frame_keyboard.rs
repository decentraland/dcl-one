use bevy::{
    diagnostic::FrameCount,
    input::{gamepad::Gamepad, keyboard::KeyboardInput, ButtonInput},
    prelude::*,
    time::{Real, TimeUpdateStrategy, Virtual},
    window::PrimaryWindow,
    winit::{RawWinitWindowEvent, WebEarlyKeyExperiment, WinitWindows},
};
use common::{
    inputs::{Action, AxisIdentifier, CommonInputAction, InputDirection, InputIdentifier, InputMap},
    latency_probe,
    same_frame_key::{WebKeyEdge, WebKeyFrame},
    sets::SceneSets,
    structs::PreviewMode,
};
use input_manager::CumulativeAxisData;
use winit::{
    event::{ElementState, WindowEvent},
    keyboard::{KeyCode as NativeKey, PhysicalKey},
};

pub(super) fn install(app: &mut App) {
    app.init_resource::<WebKeyFrame>().add_systems(
        Update,
        sample_keyboard.after(SceneSets::PostInit).before(SceneSets::Input),
    );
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
    mut last_held: Local<bool>,
    input_map: Res<InputMap>,
    axes: Res<CumulativeAxisData>,
    gamepads: Query<(), With<Gamepad>>,
    experiment: Option<Res<WebEarlyKeyExperiment>>,
) {
    let held = keys.pressed(KeyCode::KeyW);
    let prior = std::mem::replace(&mut *last_held, held);
    let step = time.delta_secs_f64();
    *witness = WebKeyFrame {
        frame: frame.0,
        step_secs: step,
        edge: None,
        logical_source: None,
        reason: "no-edge",
    };

    let window = primary.single().ok();
    let raw_id = window.and_then(|entity| Some(winit_windows.get_window(entity)?.id()));
    // Both queues are fed by the same bevy_winit window_event callback. For a single
    // direct W, its Raw event is the clone saved before convert_keyboard_input. If
    // another producer put a W in the Bevy queue, the cardinality gate fails.
    let mut raw_keys = raw.read().filter_map(|row| match &row.event {
        WindowEvent::KeyboardInput { event, is_synthetic, .. }
            if Some(row.window_id) == raw_id && event.physical_key == PhysicalKey::Code(NativeKey::KeyW) =>
        {
            if !is_synthetic && experiment.is_some() && latency_probe::is_enabled() {
                if let (Some((id, event_lo, event_hi)), Some((enqueue, dequeue))) =
                    (event.diagnostic_web_key_timing(), event.diagnostic_web_worker_timing())
                {
                    latency_probe::mark_detail("WebWorkerW", frame.0, id, [0.0; 3], serde_json::json!({
                        "down": event.state.is_pressed(),
                        "eventLoMs": latency_probe::stamp_at(event_lo),
                        "eventHiMs": latency_probe::stamp_at(event_hi),
                        "enqueueMs": latency_probe::stamp_at(enqueue),
                        "dequeueMs": latency_probe::stamp_at(dequeue),
                    }));
                }
            }
            Some((event, *is_synthetic))
        }
        _ => None,
    });
    let first_raw = raw_keys.next();
    let extra_raw = raw_keys.count() != 0;
    let mut converted_keys = converted
        .read()
        .filter(|event| Some(event.window) == window && event.key_code == KeyCode::KeyW);
    let first_converted = converted_keys.next();
    let extra_converted = converted_keys.count() != 0;
    if first_raw.is_none() && first_converted.is_none() {
        return;
    }
    let reject = |witness: &mut WebKeyFrame, reason, id| {
        witness.reason = reason;
        latency_probe::mark(reason, frame.0, id, [step as f32, 0.0, 0.0]);
    };
    let (Some((raw, false)), Some(converted), false, false) =
        (first_raw, first_converted, extra_raw, extra_converted)
    else {
        reject(&mut witness, "WebWPairMissingOrAmbiguous", 0);
        return;
    };
    let Some((source_seq, lower, upper)) = raw.diagnostic_web_key_timing() else {
        reject(&mut witness, "WebWUntrustedOrUncalibrated", 0);
        return;
    };
    let down = raw.state == ElementState::Pressed;
    if !preview.is_preview || !super::page_has_focus() || !super::viewport_active() {
        reject(&mut witness, "WebWNotActivePreview", source_seq);
        return;
    }
    let default_forward = [
        InputIdentifier::Key(KeyCode::KeyW),
        InputIdentifier::Analog(AxisIdentifier::GamepadLeft, InputDirection::Up),
    ];
    let forward = Action::Scene(CommonInputAction::IaForward);
    let axis = AxisIdentifier::GamepadLeft;
    let up = InputDirection::Up;
    if input_map.inputs.get(&forward).map(Vec::as_slice) != Some(default_forward.as_slice())
        || !gamepads.is_empty()
        || axes.down(axis, up)
        || axes.just_down(axis, up)
        || axes.just_up(axis, up)
    {
        reject(&mut witness, "WebWOtherForwardBinding", source_seq);
        return;
    }
    if converted.repeat
        || raw.repeat
        || converted.state.is_pressed() != down
        || converted.text != raw.text
        || held != down
        || prior == held
        || keys.just_pressed(KeyCode::KeyW) != down
        || keys.just_released(KeyCode::KeyW) == down
    {
        reject(&mut witness, "WebWNotConsumed", source_seq);
        return;
    }
    if experiment.is_some() && raw.diagnostic_web_worker_timing().is_some() {
        witness.logical_source = Some((source_seq, down));
    }
    if !matches!(*strategy, TimeUpdateStrategy::Automatic)
        || virtual_time.effective_speed_f64() != 1.0
        || time.delta() != virtual_time.delta()
        || time.delta() != real.delta()
        || !(0.0..=0.25).contains(&step)
        || step == 0.0
    {
        reject(&mut witness, "WebWIncompatibleClock", source_seq);
        return;
    }
    let offsets = real.last_update().and_then(|end| {
        let start = end.checked_sub(real.delta())?;
        let lo = lower.checked_duration_since(start)?.as_secs_f64();
        let hi = upper.checked_duration_since(start)?.as_secs_f64();
        (lo <= hi && hi <= step && hi - lo <= 0.002).then_some((lo, hi))
    });
    let Some((offset_lo_secs, offset_hi_secs)) = offsets else {
        reject(&mut witness, "WebWOutsideAppliedInterval", source_seq);
        return;
    };
    witness.edge = Some(WebKeyEdge {
        source_seq,
        held_after: held,
        offset_lo_secs,
        offset_hi_secs,
    });
    witness.reason = "paired-keyboard";
    latency_probe::mark(
        if down { "WebWKeyboardDown" } else { "WebWKeyboardUp" },
        frame.0,
        source_seq,
        [step as f32, offset_lo_secs as f32, offset_hi_secs as f32],
    );
}
