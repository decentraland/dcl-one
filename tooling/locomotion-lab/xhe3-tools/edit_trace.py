"""Edit movement_trace.rs: the movement model's state in each frame's extra."""
import sys

path = sys.argv[1]
s = open(path, encoding='utf-8').read()


def rep(old, new):
    global s
    assert s.count(old) == 1, old[:100]
    s = s.replace(old, new)


rep('''use dcl_component::proto_components::common::Vector3;
''', '''use dcl_component::proto_components::{
    common::Vector3,
    sdk::components::{GlideState, LocomotionGait, LocomotionState},
};
''')

rep('''fn utc_now() -> String {''', '''/// The movement model's state as JSON: `null` when the controlling scene publishes none.
fn locomotion_json(state: Option<&LocomotionState>) -> String {
    let Some(state) = state else {
        return "null".into();
    };
    let gait = match state.gait() {
        LocomotionGait::LgIdle => "idle",
        LocomotionGait::LgWalk => "walk",
        LocomotionGait::LgJog => "jog",
        LocomotionGait::LgRun => "run",
    };
    let glide = match state.glide_state() {
        GlideState::GsClosed => "closed",
        GlideState::GsOpening => "opening",
        GlideState::GsGliding => "gliding",
        GlideState::GsClosing => "closing",
    };
    format!(
        concat!(
            "{{\\"gait\\":\\"{}\\",\\"grounded\\":{},\\"jump_count\\":{},\\"glide\\":\\"{}\\",",
            "\\"stunned\\":{},\\"sliding\\":{}}}"
        ),
        gait, state.grounded, state.jump_count, glide, state.stunned, state.sliding,
    )
}

fn utc_now() -> String {''')

rep('''    ///   (by the movement scene), `vel_external` (SDK forces and impulses) and `scene_tick` (1
    ///   when the controlling scene's reply landed this frame, 0 when the frame reused its last
    ///   one).''', '''    ///   (by the movement scene), `vel_external` (SDK forces and impulses), `scene_tick` (1
    ///   when the controlling scene's reply landed this frame, 0 when the frame reused its last
    ///   one) and `locomotion` (the movement model's state the scene published: `gait`,
    ///   `grounded`, `jump_count`, `glide`, `stunned`, `sliding`; `null` when it publishes none).''')

rep('''                "\\"vel_requested\\":{},\\"vel_external\\":{},\\"scene_tick\\":{}}}}}"
            ),''', '''                "\\"vel_requested\\":{},\\"vel_external\\":{},\\"scene_tick\\":{},",
                "\\"locomotion\\":{}}}}}"
            ),''')

rep('''            scene_tick as u8,
        ));''', '''            scene_tick as u8,
            locomotion_json(movement.component.locomotion.as_ref()),
        ));''')

rep('''    #[test]
    fn a_placed_start_waits_for_the_settle_and_the_ground_but_not_for_stillness() {''', '''    #[test]
    fn the_frame_shows_the_movement_models_state_or_null() {
        assert_eq!(locomotion_json(None), "null");
        let state = LocomotionState {
            gait: LocomotionGait::LgJog as i32,
            grounded: false,
            jump_count: 2,
            glide_state: GlideState::GsOpening as i32,
            stunned: false,
            sliding: true,
        };
        let json: serde_json::Value =
            serde_json::from_str(&locomotion_json(Some(&state))).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "gait": "jog", "grounded": false, "jump_count": 2, "glide": "opening",
                "stunned": false, "sliding": true
            })
        );
    }

    #[test]
    fn a_placed_start_waits_for_the_settle_and_the_ground_but_not_for_stillness() {''')

open(path, 'w', encoding='utf-8', newline='\n').write(s)
