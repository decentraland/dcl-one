//! One client's `/live_record`, kept in a file as the client gives it.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use parking_lot::Mutex;
use serde_json::Value;

use super::Console;

const ANSWER: Duration = Duration::from_secs(20);
/// Lines asked for at once: a few seconds of frames.
const LINES: usize = 500;
/// Faster than any player runs, metres a second.
const TELEPORT: f64 = 30.0;

pub struct Recorder {
    path: PathBuf,
    file: Mutex<std::fs::File>,
}

impl Recorder {
    /// Starts recording the client's own player and the remote player `peer`.
    pub async fn start(console: &impl Console, path: PathBuf, peer: &str) -> Result<Self> {
        let file =
            std::fs::File::create(&path).with_context(|| format!("creating {}", path.display()))?;
        console
            .run(&format!("/live_record start {peer}"), ANSWER)
            .await
            .context("this build does not record (`/live_record`)")?;
        Ok(Self {
            path,
            file: Mutex::new(file),
        })
    }

    /// Writes down what was recorded so far, while the client goes on recording: a reply is never
    /// empty then, and one that is not full was all there was.
    pub async fn drain(&self, console: &impl Console) -> Result<()> {
        while self.keep_reply(console).await? >= LINES {}
        Ok(())
    }

    /// Asks for the oldest lines waiting, writes them down and says how many they were.
    async fn keep_reply(&self, console: &impl Console) -> Result<usize> {
        let line = format!("/live_record drain --max-lines {LINES}");
        let lines = console.run(&line, ANSWER).await?;
        let lines = lines.trim();
        if !lines.is_empty() {
            writeln!(self.file.lock(), "{lines}")?;
        }
        Ok(lines.lines().count())
    }

    /// Ends the recording and reads it back.
    pub async fn stop(self, console: &impl Console) -> Result<Recording> {
        console.run("/live_record stop", ANSWER).await?;
        while self.keep_reply(console).await? > 0 {}
        drop(self.file);
        Recording::read(&self.path)
    }
}

/// One drawn frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Frame {
    /// The wall clock, milliseconds, as the marks have it.
    pub wall_ms: f64,
    /// How long the frame took, seconds.
    pub took: f64,
    /// The client's own player, metres; the third axis points south.
    pub player: [f64; 3],
    /// Where it drew the other player, metres, in the axes of `player`; absent while it did not.
    pub ghost: Option<[f64; 3]>,
}

#[derive(Debug, Default)]
pub struct Recording {
    pub frames: Vec<Frame>,
    /// Lines lost because nobody drained them; absent, the recording has no footer.
    pub dropped: Option<u64>,
    /// Frames the client says it recorded, from the footer.
    pub recorded: Option<u64>,
}

impl Recording {
    pub fn read(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path)?;
        Self::parse(&text).with_context(|| format!("in {}", path.display()))
    }

    fn parse(text: &str) -> Result<Self> {
        let mut recording = Self::default();
        let lines = text.lines().filter(|line| !line.trim().is_empty());
        for (number, line) in lines.enumerate() {
            let line: Value =
                serde_json::from_str(line).with_context(|| format!("line {}", number + 1))?;
            if number == 0 {
                ensure!(line["type"] == "header", "it does not begin with a header");
            }
            if line["type"] == "footer" {
                recording.dropped = line["dropped"].as_u64();
                recording.recorded = line["frames"].as_u64();
            }
            if let Some(frame) = frame(&line) {
                recording.frames.push(frame);
            }
        }
        Ok(recording)
    }

    /// Frames drawn a second, over the frames `counts` accepts; `None` when they last less than a
    /// second together, too little for a rate.
    pub fn fps(&self, counts: impl Fn(&Frame) -> bool) -> Option<f64> {
        let took: Vec<f64> = self
            .frames
            .iter()
            .filter(|frame| frame.took > 0.0 && counts(frame))
            .map(|frame| frame.took)
            .collect();
        let lasts: f64 = took.iter().sum();
        (lasts >= 1.0).then(|| crate::casts::usize_f64(took.len()) / lasts)
    }

    /// The longest the client went without drawing the other player between two wall clock times,
    /// milliseconds.
    pub fn unseen(&self, from_ms: f64, to_ms: f64) -> f64 {
        let drawn = self.frames.iter().filter(|frame| frame.ghost.is_some());
        let drawn = drawn.map(|frame| frame.wall_ms);
        let mut last = from_ms;
        let mut longest = 0.0_f64;
        for at in drawn.filter(|at| (from_ms..=to_ms).contains(at)) {
            longest = longest.max(at - last);
            last = at;
        }
        longest.max(to_ms - last)
    }

    /// How far the client's player went between two wall clock times, metres along its way on the
    /// ground. A frame that moves it faster than any player runs is a teleport and does not count.
    pub fn travelled(&self, from_ms: f64, to_ms: f64) -> f64 {
        self.frames
            .windows(2)
            .filter(|pair| from_ms < pair[1].wall_ms && pair[0].wall_ms < to_ms)
            .map(|pair| (stepped(pair), pair[1].took))
            .filter(|(metres, took)| *metres <= TELEPORT * took)
            .map(|(metres, _)| metres)
            .sum()
    }

    /// How far the client drew the other player go between two wall clock times, metres along
    /// its way on the ground, from each frame that drew it to the next one that did.
    pub fn followed(&self, from_ms: f64, to_ms: f64) -> f64 {
        let drawn: Vec<(f64, [f64; 3])> = self
            .frames
            .iter()
            .filter_map(|frame| Some((frame.wall_ms, frame.ghost?)))
            .collect();
        drawn
            .windows(2)
            .filter(|pair| from_ms < pair[1].0 && pair[0].0 < to_ms)
            .map(|pair| ground(pair[0].1, pair[1].1))
            .sum()
    }

    /// The median horizontal speed of the client's player between two wall clock times, metres a
    /// second, and the number of frames it is of; frames it stands in do not count.
    pub fn speed(&self, from_ms: f64, to_ms: f64) -> (f64, usize) {
        let mut speeds: Vec<f64> = self
            .frames
            .windows(2)
            .filter(|pair| from_ms <= pair[0].wall_ms && pair[1].wall_ms <= to_ms)
            .filter(|pair| pair[1].took > 0.0)
            .map(|pair| stepped(pair) / pair[1].took)
            .filter(|speed| *speed > 0.5)
            .collect();
        speeds.sort_by(f64::total_cmp);
        let median = speeds.get(speeds.len() / 2).copied().unwrap_or_default();
        (median, speeds.len())
    }
}

/// How far the player moved on the ground from the first frame of `pair` to the second, metres.
fn stepped(pair: &[Frame]) -> f64 {
    ground(pair[0].player, pair[1].player)
}

/// How far apart two points are on the ground, metres.
fn ground(a: [f64; 3], b: [f64; 3]) -> f64 {
    (b[0] - a[0]).hypot(b[2] - a[2])
}

fn frame(line: &Value) -> Option<Frame> {
    let ghost = &line["ghost"];
    Some(Frame {
        // `wz` is the wall clock at the recording's zero, as this frame reads it
        wall_ms: (line["wz"].as_f64()? + line["t"].as_f64()?) * 1000.0,
        took: line["dt"].as_f64()?,
        player: position(&line["player"]["pos"])?,
        ghost: if ghost.is_object() {
            Some(position(&ghost["pos"])?)
        } else {
            None
        },
    })
}

fn position(pos: &Value) -> Option<[f64; 3]> {
    let axis = |index: usize| pos.get(index)?.as_f64();
    Some([axis(0)?, axis(1)?, axis(2)?])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A client that draws a frame between any two commands, as a real one does, and records it.
    #[derive(Default)]
    struct Fake {
        waiting: Mutex<Vec<String>>,
        frames: Mutex<usize>,
        recording: Mutex<bool>,
        said: Mutex<Vec<String>>,
    }

    impl Fake {
        fn draw(&self) {
            if *self.recording.lock() {
                let mut frames = self.frames.lock();
                self.waiting.lock().push(format!(
                    r#"{{"i":{frames},"t":{},"dt":0.02,"wz":10.0,"player":{{"pos":[0,0,0]}}}}"#,
                    crate::casts::usize_f64(*frames) * 0.02
                ));
                *frames += 1;
            }
        }
    }

    impl Console for Fake {
        async fn run(&self, line: &str, _deadline: Duration) -> Result<String> {
            self.said.lock().push(line.to_owned());
            let mut reply = "{}".to_owned();
            if line.contains("start") {
                *self.recording.lock() = true;
                self.waiting.lock().push(r#"{"type":"header"}"#.to_owned());
            } else if line.contains("stop") {
                *self.recording.lock() = false;
                let frames = *self.frames.lock();
                let footer = format!(r#"{{"type":"footer","frames":{frames},"dropped":0}}"#);
                self.waiting.lock().push(footer);
            } else {
                let mut waiting = self.waiting.lock();
                let most = waiting.len().min(LINES);
                reply = waiting.drain(..most).collect::<Vec<_>>().join("\n");
            }
            self.draw();
            Ok(reply)
        }
    }

    #[tokio::test]
    async fn a_drain_ends_while_the_client_records_and_a_stop_leaves_nothing_behind() {
        let fake = Fake::default();
        let path = std::env::temp_dir().join(format!("recorder-{}.jsonl", std::process::id()));
        let recorder = Recorder::start(&fake, path.clone(), "0xaa").await.unwrap();
        let within = Duration::from_secs(10);
        for _ in 0..2 {
            let drained = tokio::time::timeout(within, recorder.drain(&fake));
            drained.await.expect("the drain ends").unwrap();
        }
        assert_eq!(
            fake.said.lock().len(),
            3,
            "a reply that is not full ends it"
        );
        // the next replies are full
        for _ in 0..2 * LINES {
            fake.draw();
        }
        recorder.drain(&fake).await.unwrap();
        assert_eq!(fake.said.lock().len(), 6);
        for _ in 0..LINES {
            fake.draw();
        }
        let recording = recorder.stop(&fake).await.unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(recording.dropped, Some(0));
        assert_eq!(recording.recorded, Some(recording.frames.len() as u64));
        assert!(recording.frames.len() > 3 * LINES);
        assert_eq!(recording.frames[1].wall_ms, 10_020.0);
        assert_eq!(fake.said.lock()[0], "/live_record start 0xaa");
    }

    fn walk(speed: f64) -> Recording {
        let frames = (0..120)
            .map(|index| {
                let t = f64::from(index) / 60.0;
                Frame {
                    wall_ms: t * 1000.0,
                    took: 1.0 / 60.0,
                    // stands for the first second
                    player: [speed * (t - 1.0).max(0.0), 0.0, 0.0],
                    ghost: Some([0.0; 3]),
                }
            })
            .collect();
        Recording {
            frames,
            dropped: Some(0),
            recorded: Some(120),
        }
    }

    #[test]
    fn the_speed_is_of_the_frames_that_move() {
        let (speed, frames) = walk(6.0).speed(0.0, 2000.0);
        assert!((speed - 6.0).abs() < 1e-6, "{speed}");
        assert!((55..=60).contains(&frames), "{frames}");
        assert_eq!(walk(6.0).speed(0.0, 900.0), (0.0, 0));
    }

    #[test]
    fn the_way_a_player_went_leaves_out_its_teleports() {
        let mut recording = walk(6.0);
        let went = |recording: &Recording, from, to| recording.travelled(from, to);
        assert!((went(&recording, 1000.0, 1500.0) - 3.0).abs() < 0.11);
        assert_eq!(went(&recording, 0.0, 900.0), 0.0);
        for frame in &mut recording.frames[90..] {
            frame.player[2] += 20.0;
        }
        assert!((went(&recording, 1000.0, 2000.0) - 5.9).abs() < 0.11);
    }

    #[test]
    fn a_player_not_drawn_is_missed_from_the_last_frame_that_drew_it() {
        let mut recording = walk(0.0);
        assert!(recording.unseen(0.0, 1983.0) < 20.0);
        for frame in &mut recording.frames[30..90] {
            frame.ghost = None;
        }
        let unseen = recording.unseen(0.0, 1983.0);
        assert!((unseen - 61_000.0 / 60.0).abs() < 1e-6, "{unseen}");
        // to the end, and all along
        assert!((recording.unseen(0.0, 1400.0) - (1400.0 - 29_000.0 / 60.0)).abs() < 1e-6);
        assert_eq!(recording.unseen(600.0, 1400.0), 800.0);
    }

    #[test]
    fn the_rate_counts_only_the_frames_asked_for() {
        let mut recording = walk(0.0);
        for frame in recording.frames.iter_mut().take(59) {
            frame.took = 1.0 / 15.0;
        }
        assert!(recording.fps(|_| true).unwrap() < 30.0);
        let late = recording.fps(|frame| frame.wall_ms > 980.0).unwrap();
        assert!((late - 60.0).abs() < 1e-6, "{late}");
        assert_eq!(recording.fps(|frame| frame.wall_ms > 1500.0), None);
    }

    #[test]
    fn a_frame_keeps_where_it_drew_the_other_player() {
        let text = concat!(
            "{\"type\":\"header\"}\n",
            "{\"t\":0,\"dt\":0.02,\"wz\":1,\"player\":{\"pos\":[0,0,0]},\"ghost\":{\"pos\":[1,2,3]}}\n",
            "{\"t\":0.02,\"dt\":0.02,\"wz\":1,\"player\":{\"pos\":[0,0,0]},\"ghost\":{\"pos\":[4,2,7]}}\n",
            "{\"t\":0.04,\"dt\":0.02,\"wz\":1,\"player\":{\"pos\":[0,0,0]}}\n",
        );
        let recording = Recording::parse(text).unwrap();
        let ghosts: Vec<_> = recording.frames.iter().map(|frame| frame.ghost).collect();
        assert_eq!(ghosts, [Some([1.0, 2.0, 3.0]), Some([4.0, 2.0, 7.0]), None]);
        assert!((recording.followed(0.0, 2000.0) - 5.0).abs() < 1e-9);
    }

    #[test]
    fn a_recording_begins_with_its_header() {
        assert!(Recording::parse("{\"i\":0}\n").is_err());
        assert!(Recording::parse("not json\n").is_err());
        assert_eq!(
            Recording::parse("{\"type\":\"header\"}\n").unwrap().dropped,
            None
        );
    }
}
