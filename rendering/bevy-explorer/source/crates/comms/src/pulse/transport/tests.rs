use super::*;

/// A frame the tests tell apart by its one byte.
fn frame(kind: FrameKind, byte: u8) -> PulseFrame {
    PulseFrame {
        bytes: vec![byte],
        reliability: PulseReliability::Reliable,
        kind,
    }
}

/// The bytes of each frame, in order: what survived a collapse.
fn bytes(frames: Vec<PulseFrame>) -> Vec<u8> {
    frames.into_iter().flat_map(|frame| frame.bytes).collect()
}

#[test]
fn the_newest_input_of_a_run_survives() {
    let frames = vec![
        frame(FrameKind::Input, 1),
        frame(FrameKind::Input, 2),
        frame(FrameKind::Input, 3),
    ];

    assert_eq!(bytes(collapse_inputs(frames)), [3]);
}

#[test]
fn inputs_separated_by_another_frame_both_go() {
    let frames = vec![
        frame(FrameKind::Input, 1),
        frame(FrameKind::Emote, 2),
        frame(FrameKind::Input, 3),
    ];

    assert_eq!(bytes(collapse_inputs(frames)), [1, 2, 3]);
}

#[test]
fn non_input_frames_are_never_dropped() {
    let frames = vec![
        frame(FrameKind::Control, 1),
        frame(FrameKind::Teleport, 2),
        frame(FrameKind::Teleport, 3),
        frame(FrameKind::Emote, 4),
        frame(FrameKind::Control, 5),
    ];

    assert_eq!(bytes(collapse_inputs(frames)), [1, 2, 3, 4, 5]);
}

#[test]
fn an_empty_batch_stays_empty() {
    assert!(collapse_inputs(Vec::new()).is_empty());
}

#[test]
fn disconnect_codes_round_trip() {
    for code in 0..=21 {
        assert_eq!(PulseDisconnect::from_code(code).code(), code);
    }
}

/// Frames of `kind` queued `count` times at `at`, spaced `spacing` seconds apart.
fn queue(mirror: &mut ServerBudgetMirror, kind: FrameKind, count: usize, at: f64, spacing: f64) {
    for index in 0..count {
        mirror.on_queued(kind, at + index as f64 * spacing);
    }
}

#[test]
fn sixteen_inputs_at_once_fit_the_burst_and_the_seventeenth_overruns() {
    let mut mirror = ServerBudgetMirror::new();

    queue(&mut mirror, FrameKind::Input, 16, 0.0, 0.0);
    assert_eq!(mirror.overruns(), (0, 0));
    queue(&mut mirror, FrameKind::Input, 1, 0.0, 0.0);
    assert_eq!(mirror.overruns(), (1, 0));
}

#[test]
fn twenty_inputs_a_second_never_overrun() {
    let mut mirror = ServerBudgetMirror::new();

    queue(&mut mirror, FrameKind::Input, 200, 0.0, 0.05);

    assert_eq!(mirror.overruns(), (0, 0));
}

#[test]
fn teleports_and_emotes_share_the_discrete_budget_and_control_uses_none() {
    let mut mirror = ServerBudgetMirror::new();

    queue(&mut mirror, FrameKind::Teleport, 10, 0.0, 0.0);
    queue(&mut mirror, FrameKind::Emote, 7, 0.0, 0.0);
    assert_eq!(mirror.overruns(), (0, 1));
    queue(&mut mirror, FrameKind::Control, 100, 0.0, 0.0);
    queue(&mut mirror, FrameKind::WithdrawTeleport, 100, 0.0, 0.0);
    assert_eq!(mirror.overruns(), (0, 1));
}
