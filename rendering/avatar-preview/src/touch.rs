//! One horizontal drag in logical window pixels. A vertical gesture belongs to the page.

#[derive(Default)]
pub(crate) struct TouchDrag {
    fingers: Vec<u64>,
    origin: Option<(f32, f32)>,
    turning: bool,
    delta: f32,
    interrupted: bool,
}

impl TouchDrag {
    pub fn start(&mut self, id: u64, x: f32, y: f32) {
        // After a pinch, require a fresh press even if one finger stays down.
        if self.fingers.is_empty() {
            self.origin = Some((x, y));
        } else {
            self.interrupt();
        }
        self.fingers.push(id);
    }

    pub fn motion(&mut self, id: u64, x: f32, y: f32) {
        let Some((last, top)) = self.origin else {
            return;
        };
        if self.fingers != [id] {
            return;
        }
        let dx = x - last;
        if !self.turning {
            // Ignore initial jitter until the direction is clear, retaining the full distance.
            let dy = y - top;
            if dx.abs().max(dy.abs()) < 5.0 {
                return;
            }
            if dx.abs() <= dy.abs() {
                self.origin = None;
                return;
            }
            self.turning = true;
        }
        self.delta += dx;
        self.origin = Some((x, y));
    }

    pub fn finish(&mut self, id: u64, canceled: bool) {
        if self.fingers == [id] {
            if canceled {
                self.interrupt();
            }
            self.origin = None;
            self.turning = false;
        }
        self.fingers.retain(|finger| *finger != id);
    }

    pub fn interrupt(&mut self) {
        self.interrupted |= self.turning || self.delta != 0.0;
        self.origin = None;
        self.turning = false;
        self.delta = 0.0;
    }

    /// Keep a stationary drag held, and deliver the last movement even on a release frame.
    pub fn frame(&mut self) -> (bool, Option<f32>) {
        let dx = std::mem::take(&mut self.delta);
        (
            std::mem::take(&mut self.interrupted),
            (self.turning || dx != 0.0).then_some(dx),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn horizontal_motion_accumulates_until_the_frame_including_release() {
        let mut drag = TouchDrag::default();
        drag.start(1, 10., 20.);
        drag.motion(1, 11., 22.);
        assert_eq!(drag.frame(), (false, None));
        drag.motion(1, 24., 23.);
        drag.motion(1, 30., 24.);
        assert_eq!(drag.frame(), (false, Some(20.)));
        assert_eq!(drag.frame(), (false, Some(0.)));
        drag.motion(1, 20., 50.);
        drag.finish(1, false);
        assert_eq!(drag.frame(), (false, Some(-10.)));
        assert_eq!(drag.frame(), (false, None));
    }

    #[test]
    fn scrolling_never_becomes_a_turn() {
        let mut drag = TouchDrag::default();
        drag.start(1, 10., 20.);
        drag.motion(1, 16., 40.);
        drag.motion(1, 80., 40.);
        assert_eq!(drag.frame(), (false, None));
    }

    #[test]
    fn cancellation_discards_motion_and_ignores_stray_events() {
        let mut drag = TouchDrag::default();
        drag.start(1, 0., 0.);
        drag.motion(2, 90., 0.);
        assert_eq!(drag.frame(), (false, None));
        drag.motion(1, 25., 0.);
        drag.finish(1, true);
        drag.motion(1, 100., 0.);
        assert_eq!(drag.frame(), (true, None));
        assert_eq!(drag.frame(), (false, None));
    }

    #[test]
    fn disabling_input_mid_drag_does_not_resume_it_on_unlock() {
        let mut drag = TouchDrag::default();
        drag.start(1, 0., 0.);
        drag.motion(1, 10., 0.);
        assert_eq!(drag.frame(), (false, Some(10.)));
        drag.interrupt();
        drag.motion(1, 60., 0.);
        assert_eq!(drag.frame(), (true, None));
    }

    #[test]
    fn either_finger_lifting_after_a_pinch_requires_a_fresh_press() {
        for (first, last) in [(1, 2), (2, 1)] {
            let mut drag = TouchDrag::default();
            drag.start(1, 0., 0.);
            drag.motion(1, 20., 0.);
            drag.start(2, 50., 0.);
            drag.motion(2, 100., 0.);
            assert_eq!(drag.frame(), (true, None));
            drag.finish(first, false);
            drag.motion(last, 70., 0.);
            assert_eq!(drag.frame(), (false, None));
            drag.finish(last, false);
            drag.start(3, 80., 0.);
            drag.motion(3, 65., 0.);
            assert_eq!(drag.frame(), (false, Some(-15.)));
        }
    }
}
