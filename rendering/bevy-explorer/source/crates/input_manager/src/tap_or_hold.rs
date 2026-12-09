//! Tells a tap of a button from a hold. The right button's camera lock and the walk key read it:
//! a tap toggles, a hold lasts while the button is down.

/// The longest a button may be seen down, in seconds, for letting it go to be a tap. Past it the
/// release ends a hold.
const CLICK_MAX_SECS: f64 = 0.25;

#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
pub enum ClickState {
    #[default]
    None,
    /// let go within `CLICK_MAX_SECS`: a tap, for this frame only
    Clicked,
    /// down
    Held,
    /// let go after a hold, or the frame after a tap
    Released,
}

/// One frame of an action's button, as [`TapOrHold::update`] reads it.
#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
pub struct PressEdges {
    /// it went down this frame
    pub down: bool,
    /// it went up this frame
    pub up: bool,
    /// it is down now
    pub held: bool,
}

/// The press being followed: its state, when it was first seen and when the button was last seen
/// down.
#[derive(Default, Debug)]
pub struct TapOrHold {
    state: ClickState,
    pressed_at: f64,
    held_until: f64,
}

impl TapOrHold {
    /// Moves on one frame at `now` (seconds) with the frame's edges.
    pub fn update(&mut self, now: f64, edges: PressEdges) -> ClickState {
        match self.state {
            // the frame after a tap, unless the next press already came: a fast double tap
            ClickState::Clicked if !edges.down => self.state = ClickState::Released,
            ClickState::None | ClickState::Released | ClickState::Clicked => {
                if edges.down {
                    // a press and its release can arrive in one frame: the button is up again,
                    // so it is a whole tap and nothing is held
                    if edges.up && !edges.held {
                        self.state = ClickState::Clicked;
                    } else {
                        *self = Self {
                            state: ClickState::Held,
                            pressed_at: now,
                            held_until: now,
                        };
                    }
                } else {
                    self.state = ClickState::None;
                }
            }
            ClickState::Held => {
                if edges.up {
                    // timed by how long the button was seen down. The frame that brings the
                    // release is left out: a slow frame before it delays it, and that must not
                    // turn a tap into a hold. A hold that no frame after the press saw down is a
                    // tap too: nothing could act on it as held
                    if self.held_until - self.pressed_at > CLICK_MAX_SECS {
                        self.state = ClickState::Released;
                    } else {
                        self.state = ClickState::Clicked;
                    }
                } else {
                    self.held_until = now;
                }
            }
        }

        self.state
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOWN: PressEdges = PressEdges {
        down: true,
        up: false,
        held: true,
    };
    const HELD: PressEdges = PressEdges {
        down: false,
        up: false,
        held: true,
    };
    const UP: PressEdges = PressEdges {
        down: false,
        up: true,
        held: false,
    };
    const IDLE: PressEdges = PressEdges {
        down: false,
        up: false,
        held: false,
    };

    #[test]
    fn a_release_within_the_click_time_is_a_tap() {
        let mut press = TapOrHold::default();
        assert_eq!(press.update(0.0, DOWN), ClickState::Held);
        assert_eq!(press.update(0.1, HELD), ClickState::Held);
        assert_eq!(press.update(0.2, UP), ClickState::Clicked);
        assert_eq!(press.update(0.3, IDLE), ClickState::Released);
        assert_eq!(press.update(0.4, IDLE), ClickState::None);
    }

    #[test]
    fn a_button_seen_down_past_the_click_time_is_a_hold() {
        let mut press = TapOrHold::default();
        press.update(0.0, DOWN);
        press.update(0.3, HELD);
        assert_eq!(press.update(0.4, UP), ClickState::Released);
    }

    #[test]
    fn a_slow_frame_before_the_release_does_not_make_a_hold() {
        let mut press = TapOrHold::default();
        press.update(0.0, DOWN);
        // the release arrives 0.4 s later, but no frame saw the button down in between
        assert_eq!(press.update(0.4, UP), ClickState::Clicked);
    }

    #[test]
    fn a_press_the_frame_after_a_tap_is_the_next_press() {
        let mut press = TapOrHold::default();
        let both = PressEdges {
            down: true,
            up: true,
            held: false,
        };
        // a slow frame holds the first tap whole, the next brings the second press
        assert_eq!(press.update(0.0, both), ClickState::Clicked);
        assert_eq!(press.update(0.1, DOWN), ClickState::Held);
        assert_eq!(press.update(0.2, UP), ClickState::Clicked);
        assert_eq!(press.update(0.3, both), ClickState::Clicked);
        assert_eq!(press.update(0.4, IDLE), ClickState::Released);
    }

    #[test]
    fn a_press_and_release_in_one_frame_is_a_tap() {
        let mut press = TapOrHold::default();
        let both = PressEdges {
            down: true,
            up: true,
            held: false,
        };
        assert_eq!(press.update(0.0, both), ClickState::Clicked);
    }
}
