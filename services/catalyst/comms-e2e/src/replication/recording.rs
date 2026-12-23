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
const LINES: u32 = 500;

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

    /// Writes down everything recorded so far.
    pub async fn drain(&self, console: &impl Console) -> Result<()> {
        loop {
            let line = format!("/live_record drain --max-lines {LINES}");
            let lines = console.run(&line, ANSWER).await?;
            let lines = lines.trim();
            if lines.is_empty() {
                return Ok(());
            }
            writeln!(self.file.lock(), "{lines}")?;
        }
    }

    /// Ends the recording and reads it back.
    pub async fn stop(self, console: &impl Console) -> Result<Recording> {
        console.run("/live_record stop", ANSWER).await?;
        self.drain(console).await?;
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

    /// The median horizontal speed of the client's player between two wall clock times, metres a
    /// second, and the number of frames it is of; frames it stands in do not count.
    pub fn speed(&self, from_ms: f64, to_ms: f64) -> (f64, usize) {
        let mut speeds: Vec<f64> = self
            .frames
            .windows(2)
            .filter(|pair| from_ms <= pair[0].wall_ms && pair[1].wall_ms <= to_ms)
            .filter(|pair| pair[1].took > 0.0)
            .map(|pair| {
                let (a, b) = (pair[0].player, pair[1].player);
                (b[0] - a[0]).hypot(b[2] - a[2]) / pair[1].took
            })
            .filter(|speed| *speed > 0.5)
            .collect();
        speeds.sort_by(f64::total_cmp);
        let median = speeds.get(speeds.len() / 2).copied().unwrap_or_default();
        (median, speeds.len())
    }
}

fn frame(line: &Value) -> Option<Frame> {
    let player = line["player"]["pos"].as_array()?;
    let axis = |index: usize| player.get(index)?.as_f64();
    Some(Frame {
        // `wz` is the wall clock at the recording's zero, as this frame reads it
        wall_ms: (line["wz"].as_f64()? + line["t"].as_f64()?) * 1000.0,
        took: line["dt"].as_f64()?,
        player: [axis(0)?, axis(1)?, axis(2)?],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    /// A client with replies ready, the drains' in order.
    struct Fake {
        drains: Mutex<VecDeque<&'static str>>,
        said: Mutex<Vec<String>>,
    }

    impl Console for Fake {
        async fn run(&self, line: &str, _deadline: Duration) -> Result<String> {
            self.said.lock().push(line.to_owned());
            Ok(if line.contains("drain") {
                self.drains
                    .lock()
                    .pop_front()
                    .unwrap_or_default()
                    .to_owned()
            } else {
                "{}".to_owned()
            })
        }
    }

    #[tokio::test]
    async fn every_drained_line_is_kept_until_the_reply_is_empty() {
        let fake = Fake {
            drains: Mutex::new(VecDeque::from([
                "{\"type\":\"header\"}\n{\"i\":0,\"t\":0.0,\"dt\":0.02,\"wz\":10.0,\"player\":{\"pos\":[0,0,0]}}",
                "{\"i\":1,\"t\":0.02,\"dt\":0.02,\"wz\":10.0,\"player\":{\"pos\":[0.12,0,0]}}",
                "",
                "{\"type\":\"footer\",\"frames\":2,\"dropped\":0}",
            ])),
            said: Mutex::default(),
        };
        let path = std::env::temp_dir().join(format!("recorder-{}.jsonl", std::process::id()));
        let recorder = Recorder::start(&fake, path.clone(), "0xaa").await.unwrap();
        recorder.drain(&fake).await.unwrap();
        let recording = recorder.stop(&fake).await.unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap().lines().count(), 4);
        let _ = std::fs::remove_file(&path);
        assert_eq!(recording.dropped, Some(0));
        assert_eq!(recording.recorded, Some(2));
        assert_eq!(recording.frames.len(), 2);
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
    fn a_recording_begins_with_its_header() {
        assert!(Recording::parse("{\"i\":0}\n").is_err());
        assert!(Recording::parse("not json\n").is_err());
        assert_eq!(
            Recording::parse("{\"type\":\"header\"}\n").unwrap().dropped,
            None
        );
    }
}
