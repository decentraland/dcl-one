//! Plays a case's movement script on the sender.
//!
//! The steps run on this process's clock: a step lasts as long as the script says however long
//! the client's console takes to answer, so a slow answer never stretches the movement.

use std::collections::BTreeMap;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use futures::StreamExt;
use futures::stream::FuturesUnordered;
use serde::Serialize;
use tokio::sync::mpsc;
use tokio::time::Instant;

use super::Console;
use crate::cases::Step;

/// How often a step that ends at a distance reads it.
const DISTANCE_POLL: Duration = Duration::from_millis(200);
/// A step that ends at a distance gives up after this long, unless it says.
const DISTANCE_MAX_MS: f64 = 60_000.0;
/// A sender whose distance has not changed by a metre for this long is against scenery: it jumps.
const STUCK: Duration = Duration::from_secs(2);
/// How long the console may take to answer a key or, past its duration, a move.
const ANSWER: Duration = Duration::from_secs(10);

/// What a script acts on.
pub struct Player<'a, C> {
    pub console: &'a C,
    /// Where the script starts, world metres: what `move_to` counts from.
    pub start: [f64; 3],
    /// Where the observer stands: what `until_*_m` measures to.
    pub observer: [f64; 3],
    /// How long a tapped key stays down.
    pub tap: Duration,
    /// Notes the start of a step that carries a mark, as it happens.
    pub mark: &'a (dyn Fn(&str) + Sync),
    /// The wall clock, unix milliseconds: what `until_clock` waits for.
    pub wall: &'a (dyn Fn() -> f64 + Sync),
    /// Starts the case's hold.
    pub hold: &'a (dyn Fn() -> Result<()> + Sync),
}

/// The keys that move a player.
const DIRECTIONS: [&str; 4] = ["KeyW", "KeyA", "KeyS", "KeyD"];

/// A direction key held down, from when the client took it to when it let it go: the wall clock,
/// unix milliseconds.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Held {
    pub code: String,
    pub from: f64,
    pub to: f64,
}

/// What became of the script's keys.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Keys {
    /// How many times a key went down or up.
    pub keys: usize,
    /// How late the client took them, after the script's time for each.
    pub mean_ms: f64,
    pub max_ms: f64,
    pub held: Vec<Held>,
}

struct Key {
    code: String,
    down: bool,
    at: Instant,
}

/// Where the script is.
struct Timeline {
    /// What its steps have taken so far. A tap takes nothing: the time its key is down comes out of
    /// the steps after it, as in the other layers that play the case file.
    at: Instant,
    /// When the last tapped key comes up.
    released: Instant,
}

impl Timeline {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            at: now,
            released: now,
        }
    }

    /// When the next key is due: a step after a tap waits for its key to come up.
    fn due(&self) -> Instant {
        self.at.max(self.released)
    }
}

struct Lanes {
    keys: mpsc::UnboundedSender<Key>,
    moves: mpsc::UnboundedSender<(String, Duration)>,
}

/// Whether `steps` press keys, which only a client with a browser's keyboard takes.
pub fn needs_keyboard(steps: &[Step]) -> bool {
    steps.iter().any(|step| {
        !step.keys.is_empty()
            || step.tap.is_some()
            // a step that ends at a distance jumps when it is stuck
            || step.until_farther_m.is_some()
            || step.until_closer_m.is_some()
            || needs_keyboard(&step.during)
    })
}

/// The longest `steps` may take with a tapped key down for `tap`, console answers aside.
pub fn longest(steps: &[Step], tap: Duration) -> Duration {
    let one = |step: &Step| {
        let mut lasts = millis(step.ms.unwrap_or_default()) + longest(&step.during, tap);
        if step.tap.is_some() {
            lasts += tap;
        }
        if let Some(to) = step.move_to {
            lasts += millis(to.ms);
        }
        if step.until_farther_m.is_some() || step.until_closer_m.is_some() {
            lasts += millis(step.max_ms.unwrap_or(DISTANCE_MAX_MS));
        }
        lasts
    };
    steps.iter().map(one).sum()
}

impl<C: Console> Player<'_, C> {
    /// Plays `steps` to their end. Fails when the client refuses a key or a move; a key may then
    /// still be down.
    pub async fn play(&self, steps: &[Step]) -> Result<Keys> {
        let (keys, key_lane) = mpsc::unbounded_channel();
        let (moves, move_lane) = mpsc::unbounded_channel();
        let script = async {
            // the lanes end when the script has: they own nothing else that sends
            let lanes = Lanes { keys, moves };
            let mut clock = Timeline::new();
            self.steps(steps, &lanes, &mut clock).await
        };
        let ((), pressed, ()) =
            tokio::try_join!(script, self.press(key_lane), self.travel(move_lane))?;
        Ok(pressed)
    }

    async fn steps(&self, steps: &[Step], lanes: &Lanes, clock: &mut Timeline) -> Result<()> {
        for step in steps {
            if let Some(mark) = &step.mark {
                (self.mark)(mark);
            }
            if step.hold {
                (self.hold)()?;
            }
            if let Some(until) = step.until_clock {
                clock.at = Instant::now() + millis(until.wait_ms((self.wall)()));
                tokio::time::sleep_until(clock.at).await;
            }
            if let Some(code) = &step.tap {
                lanes.tap(code, self.tap, clock).await?;
            }
            for code in &step.keys {
                lanes.key(code, true, clock.due())?;
            }
            if let Some(to) = step.move_to {
                let [x, y, z] = self.start;
                let (x, z) = (x + to.x, z + to.z);
                let mut line = format!("/move_player_to {x} {y} {z}");
                if to.ms > 0.0 {
                    line += &format!(" {}", to.ms / 1000.0);
                }
                let lasts = millis(to.ms);
                lanes
                    .moves
                    .send((line, lasts + ANSWER))
                    .map_err(|_| anyhow!("the moves stopped"))?;
                clock.at += lasts;
                tokio::time::sleep_until(clock.at).await;
            }
            if !step.during.is_empty() {
                Box::pin(self.steps(&step.during, lanes, clock)).await?;
            }
            if step.until_farther_m.is_some() || step.until_closer_m.is_some() {
                self.until(step, lanes).await?;
                clock.at = Instant::now();
            }
            clock.at += millis(step.ms.unwrap_or_default());
            tokio::time::sleep_until(clock.at).await;
            for code in step.keys.iter().rev() {
                lanes.key(code, false, clock.due())?;
            }
        }
        Ok(())
    }

    /// Waits until the sender is as far from the observer, or as close, as the step says. Fails
    /// when it is not in the step's time: the rest of the script would play somewhere else.
    async fn until(&self, step: &Step, lanes: &Lanes) -> Result<()> {
        let ends = Instant::now() + millis(step.max_ms.unwrap_or(DISTANCE_MAX_MS));
        let mut moved = (f64::NAN, Instant::now());
        let mut last = f64::NAN;
        while Instant::now() < ends {
            let [x, _, z] = super::position(self.console).await?;
            let distance = (x - self.observer[0]).hypot(z - self.observer[2]);
            last = distance;
            if step.until_farther_m.is_some_and(|far| distance > far)
                || step.until_closer_m.is_some_and(|close| distance < close)
            {
                return Ok(());
            }
            if moved.0.is_nan() || (distance - moved.0).abs() > 1.0 {
                moved = (distance, Instant::now());
            } else if moved.1.elapsed() > STUCK {
                lanes.tap("Space", self.tap, &mut Timeline::new()).await?;
                moved.1 = Instant::now();
            }
            tokio::time::sleep(DISTANCE_POLL).await;
        }
        let (wanted, metres) = match (step.until_farther_m, step.until_closer_m) {
            (Some(far), _) => ("farther", far),
            (None, close) => ("closer", close.unwrap_or_default()),
        };
        bail!(
            "the step `{}` ran out of time {:.1} m from the observer, not {wanted} than {metres} m",
            step.mark.as_deref().unwrap_or("without a mark"),
            last
        )
    }

    /// Hands the client its keys one at a time, in the script's order.
    async fn press(&self, mut keys: mpsc::UnboundedReceiver<Key>) -> Result<Keys> {
        let mut late = Vec::new();
        let mut down_since = BTreeMap::new();
        let mut held = Vec::new();
        while let Some(Key { code, down, at }) = keys.recv().await {
            let state = if down { "down" } else { "up" };
            let line = format!("/press_key {code} --state {state}");
            let answer = self.console.run(&line, ANSWER).await?;
            // a key the page made up itself moves the player too, but not as a player's does
            ensure!(
                !answer.contains("synthetic"),
                "`{line}` was not a real key press: {answer}"
            );
            late.push(at.elapsed().as_secs_f64() * 1000.0);
            if !DIRECTIONS.contains(&code.as_str()) {
                continue;
            }
            let now = (self.wall)();
            if down {
                down_since.insert(code, now);
            } else if let Some(from) = down_since.remove(&code) {
                held.push(Held {
                    code,
                    from,
                    to: now,
                });
            }
        }
        if late.is_empty() {
            return Ok(Keys::default());
        }
        Ok(Keys {
            keys: late.len(),
            mean_ms: late.iter().sum::<f64>() / crate::casts::usize_f64(late.len()),
            max_ms: late.iter().copied().fold(0.0, f64::max),
            held,
        })
    }

    /// Runs the moves beside each other: each answers only when it ends, and the next may cut it
    /// short.
    async fn travel(&self, mut moves: mpsc::UnboundedReceiver<(String, Duration)>) -> Result<()> {
        let mut under_way = FuturesUnordered::new();
        let mut sent = 0usize;
        let mut open = true;
        while open || !under_way.is_empty() {
            tokio::select! {
                next = moves.recv(), if open => match next {
                    Some((line, deadline)) => {
                        sent += 1;
                        let number = sent;
                        under_way.push(async move {
                            let answer = self.console.run(&line, deadline).await;
                            (number, line, answer)
                        });
                    }
                    None => open = false,
                },
                Some((number, line, answer)) = under_way.next() => {
                    if let Err(error) = answer {
                        let superseded =
                            number < sent && format!("{error:#}").contains("cancelled");
                        if !superseded {
                            return Err(error).with_context(|| format!("`{line}`"));
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

impl Lanes {
    fn key(&self, code: &str, down: bool, at: Instant) -> Result<()> {
        let code = code.to_owned();
        self.keys
            .send(Key { code, down, at })
            .map_err(|_| anyhow!("the keys stopped"))
    }

    async fn tap(&self, code: &str, lasts: Duration, clock: &mut Timeline) -> Result<()> {
        let down = clock.due();
        self.key(code, true, down)?;
        clock.released = down + lasts;
        tokio::time::sleep_until(clock.released).await;
        self.key(code, false, clock.released)
    }
}

fn millis(ms: f64) -> Duration {
    Duration::from_secs_f64(ms.max(0.0) / 1000.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    #[test]
    fn the_longest_a_script_may_take_counts_every_kind_of_step() {
        let steps: Vec<Step> = serde_json::from_str(
            r#"[{"ms":1000},{"tap":"Space"},{"move_to":{"x":0,"z":24,"ms":4000}},
                {"keys":["KeyW"],"until_farther_m":30,"max_ms":7000},
                {"keys":["KeyS"],"until_closer_m":5},
                {"keys":["KeyW"],"during":[{"ms":200},{"ms":300}],"ms":100}]"#,
        )
        .unwrap();
        let tap = Duration::from_millis(80);
        assert_eq!(longest(&steps, tap), Duration::from_millis(72_680));
    }

    /// A client that takes `answers` to answer and writes down what it was told, and when.
    struct Fake {
        started: Instant,
        answers: Duration,
        said: Mutex<Vec<(u128, String)>>,
        /// Its distance east of the observer, by the time since the start.
        east: fn(f64) -> f64,
        refuses: Option<&'static str>,
    }

    impl Fake {
        fn new(answers_ms: u64) -> Self {
            Self {
                started: Instant::now(),
                answers: Duration::from_millis(answers_ms),
                said: Mutex::default(),
                east: |_| 0.0,
                refuses: None,
            }
        }

        fn note(&self, what: &str) {
            let at = self.started.elapsed().as_millis();
            self.said.lock().push((at, what.to_owned()));
        }

        fn said(&self) -> Vec<(u128, String)> {
            self.said.lock().clone()
        }
    }

    impl Console for Fake {
        async fn run(&self, line: &str, _deadline: Duration) -> Result<String> {
            if line == "/world_state" {
                let east = (self.east)(self.started.elapsed().as_secs_f64());
                return Ok(format!(r#"{{"position":[{east},0,0]}}"#));
            }
            self.note(line.trim_start_matches('/'));
            tokio::time::sleep(self.answers).await;
            if let Some(refused) = self.refuses.filter(|refused| line.contains(refused)) {
                anyhow::bail!("{refused} refused");
            }
            Ok(String::new())
        }
    }

    async fn play(fake: &Fake, script: &str) -> Result<Keys> {
        let steps: Vec<Step> = serde_json::from_str(script).unwrap();
        Player {
            console: fake,
            start: [360.0, 0.5, 680.0],
            observer: [0.0; 3],
            tap: Duration::from_millis(120),
            mark: &|name| fake.note(&format!("mark {name}")),
            // 21 s into a period of 22 s as the script starts
            wall: &|| 22_000.0 * 7.0 + 21_000.0 + fake.started.elapsed().as_secs_f64() * 1000.0,
            hold: &|| {
                fake.note("hold");
                Ok(())
            },
        }
        .play(&steps)
        .await
    }

    fn at(fake: &Fake, what: &str) -> Vec<u128> {
        fake.said()
            .iter()
            .filter(|(_, said)| said == what)
            .map(|(at, _)| *at)
            .collect()
    }

    #[tokio::test(start_paused = true)]
    async fn keys_go_down_in_order_and_up_in_reverse_around_what_they_hold() {
        let fake = Fake::new(0);
        let script = r#"[
            {"mark":"stand","ms":500},
            {"mark":"run","keys":["ShiftLeft","KeyW"],"during":[
                {"ms":100},{"mark":"left","keys":["KeyA"],"ms":200},{"tap":"Space"}]},
            {"mark":"end","ms":50}]"#;
        play(&fake, script).await.unwrap();
        let said = fake.said();
        let keys: Vec<_> = said
            .iter()
            .filter_map(|(_, said)| said.strip_prefix("press_key "))
            .collect();
        assert_eq!(
            keys,
            [
                "ShiftLeft --state down",
                "KeyW --state down",
                "KeyA --state down",
                "KeyA --state up",
                "Space --state down",
                "Space --state up",
                "KeyW --state up",
                "ShiftLeft --state up",
            ]
        );
        assert_eq!(at(&fake, "mark run"), [500]);
        assert_eq!(at(&fake, "mark left"), [600]);
        assert_eq!(at(&fake, "mark end"), [920]);
        assert_eq!(at(&fake, "press_key KeyA --state up"), [800]);
        assert_eq!(at(&fake, "press_key Space --state up"), [920]);
    }

    #[tokio::test(start_paused = true)]
    async fn the_time_a_tapped_key_is_down_comes_out_of_the_next_step() {
        let fake = Fake::new(0);
        let script = r#"[{"tap":"Space"},{"ms":350},{"mark":"air","tap":"Space"},{"ms":600},
            {"mark":"walk-on","tap":"ControlLeft"},{"mark":"walk","keys":["KeyW"],"ms":5000},
            {"mark":"stop"}]"#;
        let keys = play(&fake, script).await.unwrap();
        assert_eq!(at(&fake, "press_key Space --state up"), [120, 470]);
        assert_eq!(at(&fake, "mark air"), [350]);
        assert_eq!(at(&fake, "mark walk-on"), [950]);
        assert_eq!(at(&fake, "press_key KeyW --state down"), [1070]);
        assert_eq!(at(&fake, "press_key KeyW --state up"), [5950]);
        assert_eq!(at(&fake, "mark stop"), [5950]);
        assert_eq!(keys.max_ms, 0.0, "the tap is not the console's delay");
    }

    #[tokio::test(start_paused = true)]
    async fn slow_answers_do_not_stretch_the_script() {
        let fake = Fake::new(70);
        let script = r#"[
            {"mark":"a","keys":["KeyW"],"ms":1000},
            {"mark":"b","keys":["KeyS"],"ms":1000},
            {"mark":"c","ms":1000},
            {"mark":"d"}]"#;
        let keys = play(&fake, script).await.unwrap();
        for (mark, starts) in [("a", 0), ("b", 1000), ("c", 2000), ("d", 3000)] {
            assert_eq!(at(&fake, &format!("mark {mark}")), [starts], "{mark}");
        }
        // up and down go out at the same moment, so the second waits for the first's answer
        assert_eq!(at(&fake, "press_key KeyS --state down"), [1070]);
        assert_eq!(keys.keys, 4);
        assert!((keys.max_ms - 140.0).abs() < 1e-6);
    }

    #[tokio::test(start_paused = true)]
    async fn only_direction_keys_are_noted_as_held_from_when_the_client_took_them() {
        let fake = Fake::new(50);
        let script = r#"[{"ms":1000},{"keys":["ShiftLeft","KeyW"],"during":[
            {"ms":400},{"keys":["KeyA"],"ms":600},{"tap":"Space"}]},{"ms":100}]"#;
        let keys = play(&fake, script).await.unwrap();
        let began = 22_000.0 * 7.0 + 21_000.0;
        let held: Vec<_> = keys
            .held
            .iter()
            .map(|held| (held.code.as_str(), held.from - began, held.to - began))
            .collect();
        assert_eq!(held.len(), 2, "{held:?}");
        for (held, wanted) in held.iter().zip([
            ("KeyA", 1450.0, 2050.0),
            // the tap's own press and release are answered first
            ("KeyW", 1100.0, 2220.0),
        ]) {
            assert_eq!(held.0, wanted.0);
            assert!((held.1 - wanted.1).abs() < 2.0, "{held:?}");
            assert!((held.2 - wanted.2).abs() < 2.0, "{held:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_hold_starts_at_its_step() {
        let fake = Fake::new(30);
        let script = r#"[{"ms":2500},{"keys":["KeyW"],"during":[
            {"ms":1000},{"mark":"hold","hold":true},{"ms":3000}]},{"mark":"stop","ms":700}]"#;
        play(&fake, script).await.unwrap();
        assert_eq!(at(&fake, "hold"), [3500]);
        assert_eq!(at(&fake, "mark stop"), [6500]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_wait_for_the_clock_moves_the_rest_of_the_script_on() {
        let fake = Fake::new(0);
        let script = r#"[{"ms":500},{"until_clock":{"every_ms":22000,"at_ms":100}},
            {"mark":"on","keys":["KeyW"],"ms":450},{"mark":"ride","ms":1000},
            {"until_clock":{"every_ms":22000,"at_ms":200}},{"mark":"off"}]"#;
        play(&fake, script).await.unwrap();
        assert_eq!(at(&fake, "mark on"), [1100]);
        assert_eq!(at(&fake, "press_key KeyW --state down"), [1100]);
        assert_eq!(at(&fake, "mark ride"), [1550]);
        assert_eq!(at(&fake, "mark off"), [23_200]);
    }

    #[tokio::test(start_paused = true)]
    async fn moves_count_from_the_start_and_do_not_wait_for_the_one_before() {
        // each answers after its move should have ended
        let fake = Fake::new(4100);
        let script = r#"[{"move_to":{"x":0,"z":24,"ms":4000}},{"move_to":{"x":0,"z":0,"ms":4000}},
            {"move_to":{"x":-20,"z":0,"ms":0}},{"mark":"end"}]"#;
        play(&fake, script).await.unwrap();
        assert_eq!(at(&fake, "move_player_to 360 0.5 704 4"), [0]);
        assert_eq!(at(&fake, "move_player_to 360 0.5 680 4"), [4000]);
        assert_eq!(at(&fake, "move_player_to 340 0.5 680"), [8000]);
        assert_eq!(at(&fake, "mark end"), [8000]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_step_ends_once_the_sender_is_far_enough_and_fails_when_it_never_is() {
        let mut fake = Fake::new(0);
        fake.east = |seconds| 10.0 * seconds;
        let script = r#"[{"keys":["KeyW"],"until_farther_m":50},{"mark":"far"}]"#;
        play(&fake, script).await.unwrap();
        let far = at(&fake, "mark far")[0];
        assert!((5000..5400).contains(&far), "{far}");

        // against a wall it jumps, and fails in time
        let mut fake = Fake::new(0);
        fake.east = |_| 10.0;
        let script = r#"[{"mark":"back","keys":["KeyW"],"until_closer_m":5,"max_ms":5000},
            {"mark":"end"}]"#;
        let error = play(&fake, script).await.unwrap_err().to_string();
        assert!(
            error.contains("`back` ran out of time 10.0 m") && error.contains("closer than 5 m"),
            "{error}"
        );
        assert!(at(&fake, "mark end").is_empty());
        assert!(fake.started.elapsed() <= Duration::from_millis(5400));
        assert_eq!(at(&fake, "press_key Space --state down").len(), 2);

        // past the observer at 12 m to its side, it never comes closer than that
        let mut fake = Fake::new(0);
        fake.east = |seconds| (158.0 - 10.0 * seconds).hypot(12.0);
        let script = r#"[{"keys":["KeyW"],"until_closer_m":12},{"mark":"end"}]"#;
        let error = play(&fake, script).await.unwrap_err().to_string();
        assert!(error.contains("closer than 12 m"), "{error}");
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_key_ends_the_script() {
        let mut fake = Fake::new(10);
        fake.refuses = Some("KeyS");
        let script = r#"[{"keys":["KeyW"],"ms":100},{"keys":["KeyS"],"ms":100},{"ms":60000},{"mark":"end"}]"#;
        let error = play(&fake, script).await.unwrap_err();
        assert!(format!("{error:#}").contains("KeyS refused"), "{error:#}");
        assert!(at(&fake, "mark end").is_empty());
    }

    #[test]
    fn only_scripts_of_moves_need_no_keyboard() {
        let needs =
            |script: &str| needs_keyboard(&serde_json::from_str::<Vec<Step>>(script).unwrap());
        assert!(!needs(r#"[{"ms":1},{"move_to":{"x":0,"z":1,"ms":1}}]"#));
        assert!(needs(r#"[{"ms":1,"during":[{"keys":["KeyW"]}]}]"#));
        assert!(needs(r#"[{"tap":"Space"}]"#));
    }
}
