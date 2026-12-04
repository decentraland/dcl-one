//! The scene loop's pacing natively: the grid deadline ([`super::grid_deadline`]), waits for
//! replies on the native sleep, kept clear of the deadline by the spin sleeper's accuracy, and
//! with a frame cap the frame limiter's sleep to the deadline after the loop. Without a renderer
//! a wait ends on a reply instead of polling for one, and the frame limiter's sleep is a plain one.

use std::{
    sync::Arc,
    task::{Context, Poll, Wake, Waker},
    time::Duration,
};

use bevy::{
    platform::time::Instant,
    prelude::{App, Plugin, Resource, World},
};
use spin_sleep::SpinSleeper;

use super::FrameGrid;
use crate::SceneUpdates;

pub struct LoopPacingPlugin;

impl Plugin for LoopPacingPlugin {
    fn build(&self, app: &mut App) {
        let no_renderer = app
            .world()
            .contains_resource::<common::structs::NoRenderApp>();
        app.insert_resource(LoopPacing {
            // no frame to present: a plain sleep's late wake costs nothing, spinning costs a core
            plain_sleep: no_renderer && common::util::headless_switch("PLAIN_SLEEP"),
            reply_wait: no_renderer && common::util::headless_switch("BLOCKING_REPLY_WAIT"),
            ..Default::default()
        });
    }
}

#[derive(Resource, Default)]
pub struct LoopPacing {
    grid: FrameGrid,
    sleeper: SpinSleeper,
    plain_sleep: bool,
    /// A wait for replies ends on a reply instead of polling for one.
    reply_wait: bool,
}

impl LoopPacing {
    /// Starts the frame's scene loop, which starts at `loop_start`, on the grid deadline
    /// ([`FrameGrid::advance`]). A native sleep can wake late by the sleeper's accuracy, so no
    /// wait for replies ends closer to the deadline than that. `frame` is the frame target, None
    /// with an uncapped frame rate.
    pub fn begin(&mut self, loop_start: Instant, frame: Option<Duration>) -> PacedLoop {
        let grid = self.grid.advance(loop_start, frame);
        PacedLoop {
            deadline: grid,
            last_wait_end: grid - Duration::new(0, self.sleeper.native_accuracy_ns()),
            capped: frame.is_some(),
            reply_wait: self.reply_wait,
        }
    }

    /// Ends the frame's scene loop: with a frame cap, sleeps to its deadline (the frame limiter).
    pub fn end(&mut self, paced: PacedLoop, _loop_end: Instant) {
        if paced.capped {
            if let Some(sleep_time) = paced.deadline.checked_duration_since(Instant::now()) {
                if self.plain_sleep {
                    std::thread::sleep(sleep_time);
                } else {
                    self.sleeper.sleep(sleep_time);
                }
            }
        }
    }
}

/// One frame's scene loop ([`LoopPacing::begin`]).
pub struct PacedLoop {
    /// The loop starts no pass after it.
    pub deadline: Instant,
    /// No wait for replies ends after it.
    pub last_wait_end: Instant,
    capped: bool,
    reply_wait: bool,
}

impl PacedLoop {
    /// Before a pass: nothing to note natively.
    pub fn pass_start(&mut self) {}

    /// Waits `wait`, until `next_pass`: the sleep the sleeper's accuracy is for. When a reply
    /// ends the waits, waits for one until `last_wait_end` instead, and keeps it for the next pass.
    pub fn wait(&mut self, world: &mut World, _next_pass: Instant, wait: Duration) {
        if !self.reply_wait {
            spin_sleep::native_sleep(wait);
            return;
        }
        let mut updates = world.resource_mut::<SceneUpdates>();
        if let Some(reply) = recv_until(updates.receiver(), self.last_wait_end) {
            updates.stashed.push_back(reply);
        }
    }
}

struct Unpark(std::thread::Thread);

impl Wake for Unpark {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

/// The channel's next message, waiting for it until `until` with this thread parked: a parked
/// thread wakes as late as a native sleep, which `last_wait_end` already allows for. None at
/// `until`, or once the channel is closed.
fn recv_until<T>(receiver: &mut tokio::sync::mpsc::Receiver<T>, until: Instant) -> Option<T> {
    let waker = Waker::from(Arc::new(Unpark(std::thread::current())));
    let mut context = Context::from_waker(&waker);
    loop {
        if let Poll::Ready(message) = receiver.poll_recv(&mut context) {
            return message;
        }
        // a park can end with nothing sent: poll again
        std::thread::park_timeout(until.checked_duration_since(Instant::now())?);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::loop_pacing::tests::{ms, T};

    #[test]
    fn the_loop_keeps_the_grid_and_its_waits_clear_of_it_by_the_sleepers_accuracy() {
        let mut pacing = LoopPacing::default();
        let s = Instant::now();
        let grid = s + ms(9.0);
        pacing.grid.next_frame_end = grid;
        let paced = pacing.begin(s, Some(T));
        assert_eq!(paced.deadline, grid);
        assert_eq!(
            grid - paced.last_wait_end,
            Duration::new(0, pacing.sleeper.native_accuracy_ns())
        );
    }

    #[test]
    fn a_reply_ends_the_wait_for_one() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let start = Instant::now();
        let replier = std::thread::spawn(move || {
            std::thread::sleep(ms(20.0));
            sender.blocking_send(7).unwrap();
        });
        let reply = recv_until(&mut receiver, start + Duration::from_secs(10));
        assert_eq!(reply, Some(7));
        assert!(start.elapsed() < Duration::from_secs(5));
        replier.join().unwrap();
    }

    #[test]
    fn a_wait_without_a_reply_ends_at_its_limit() {
        let (_sender, mut receiver) = tokio::sync::mpsc::channel::<u8>(1);
        let until = Instant::now() + ms(20.0);
        assert_eq!(recv_until(&mut receiver, until), None);
        assert!(Instant::now() >= until);
    }

    // the reply the wait took off the channel is still the next one the loop receives
    #[test]
    fn the_loops_wait_keeps_the_reply_for_the_next_pass() {
        let mut world = World::new();
        let updates = crate::scene_spawn_slice::tests::scene_updates(Some(T));
        let scene = dcl_types::SceneId::DUMMY;
        updates
            .sender
            .try_send((scene, dcl_types::SceneResponse::WaitingForInspector))
            .unwrap();
        world.insert_resource(updates);

        let mut pacing = LoopPacing {
            reply_wait: true,
            ..Default::default()
        };
        let start = Instant::now();
        let mut paced = pacing.begin(start, Some(T));
        paced.wait(&mut world, start, ms(1.0));

        let mut updates = world.resource_mut::<SceneUpdates>();
        assert!(matches!(
            updates.next_reply(),
            Ok((id, dcl_types::SceneResponse::WaitingForInspector)) if id == scene
        ));
        assert!(updates.next_reply().is_err());
    }

    /// With a frame cap the loop's end sleeps to the deadline; uncapped it returns at once.
    #[test]
    fn the_frame_limiter_sleeps_to_the_deadline_only_with_a_frame_cap() {
        let mut pacing = LoopPacing::default();
        let s = Instant::now();
        pacing.grid.next_frame_end = s + ms(2.0);
        let capped = pacing.begin(s, Some(T));
        pacing.end(capped, s);
        assert!(Instant::now() >= s + ms(2.0));

        let s = Instant::now();
        pacing.grid.next_frame_end = s + Duration::from_secs(10);
        let uncapped = pacing.begin(s, None);
        pacing.end(uncapped, s);
        assert!(Instant::now() < s + Duration::from_secs(10));
    }
}
