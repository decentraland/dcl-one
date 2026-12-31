//! Which loads a comparison takes, in what order, and which of them are done.
//!
//! A load is one start of both clients: one arm, every case once, or a single case where the
//! clients cannot connect again between two. Repeats alternate the order of
//! the arms (A B, B A, …), so a machine that warms up or slows down during the run favours no
//! arm, and each repeat starts at another case, so no case always comes first.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};

/// The mark that ends a load's recording: a load without it was cut short.
pub const DONE: &str = "done";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Load {
    /// From 1, in the order the loads run.
    pub number: u32,
    /// The seed of the load's networks: the arms of one repeat meet the same one, and no two
    /// repeats of a case do.
    pub seed: u32,
    pub arm: String,
    pub cases: Vec<String>,
}

impl Load {
    fn directory(&self) -> String {
        format!("{:02}-{}", self.number, self.arm)
    }
}

/// Every load of `repeats` repeats, in order. `apart`, each case is a load of its own, the arms
/// next to each other in it.
pub fn loads(arms: &[String], cases: &[String], repeats: u32, apart: bool) -> Vec<Load> {
    let mut loads = Vec::new();
    for repeat in 0..repeats {
        let mut order: Vec<&String> = arms.iter().collect();
        if repeat % 2 == 1 {
            order.reverse();
        }
        let mut cases = cases.to_vec();
        let first = usize::try_from(repeat).unwrap_or_default() % cases.len().max(1);
        cases.rotate_left(first);
        let together = if apart { 1 } else { cases.len().max(1) };
        for cases in cases.chunks(together) {
            let seed = crate::casts::index_u32(loads.len() / order.len().max(1) + 1);
            for arm in &order {
                loads.push(Load {
                    number: crate::casts::index_u32(loads.len() + 1),
                    seed,
                    arm: (*arm).clone(),
                    cases: cases.to_vec(),
                });
            }
        }
    }
    loads
}

/// What a directory of loads was measured with. A run resumed in it must ask for the same.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Setup {
    pub transport: String,
    /// Which client runs the arm's build.
    pub arm_on: String,
    /// The arms in order, each with its build's revision.
    pub arms: Vec<(String, String)>,
    /// SHA-256 of this executable, which the Pulse server is part of.
    pub server: String,
    pub cases: Vec<String>,
    /// SHA-256 of the case file: the same name may mean other conditions in another version.
    pub case_file: String,
    pub base_domain: String,
}

/// The directory a run keeps its loads in: valid ones in `loads/`, every other attempt in
/// `attempts/`.
pub struct Store {
    root: PathBuf,
}

impl Store {
    /// Opens `root` for `setup`, new or to go on with. Refuses one measured with another setup.
    pub fn open(root: &Path, setup: &Setup) -> Result<Self> {
        for directory in ["loads", "attempts"] {
            let path = root.join(directory);
            std::fs::create_dir_all(&path)
                .with_context(|| format!("creating {}", path.display()))?;
        }
        let file = root.join("setup.json");
        if file.exists() {
            let before: Setup = serde_json::from_slice(&std::fs::read(&file)?)
                .with_context(|| format!("reading {}", file.display()))?;
            ensure!(
                before == *setup,
                "{} holds loads measured with another setup ({}): name a new --out",
                root.display(),
                file.display()
            );
        } else {
            std::fs::write(&file, serde_json::to_vec_pretty(setup)?)?;
        }
        Ok(Self {
            root: root.to_owned(),
        })
    }

    /// Whether `load` has a valid recording already.
    pub fn has(&self, load: &Load) -> bool {
        ended(&self.valid(load))
    }

    pub fn valid(&self, load: &Load) -> PathBuf {
        self.root.join("loads").join(load.directory())
    }

    /// A new directory for the next attempt at `load`.
    pub fn attempt(&self, load: &Load) -> Result<PathBuf> {
        for number in 1..1000 {
            let path = self
                .root
                .join("attempts")
                .join(format!("{}-{number}", load.directory()));
            match std::fs::create_dir(&path) {
                Ok(()) => return Ok(path),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    return Err(error).with_context(|| format!("creating {}", path.display()));
                }
            }
        }
        anyhow::bail!("{} has a thousand attempts", load.directory())
    }

    /// Files the attempt as the valid recording of `load`.
    pub fn accept(&self, load: &Load, attempt: &Path) -> Result<PathBuf> {
        let valid = self.valid(load);
        std::fs::rename(attempt, &valid)
            .with_context(|| format!("moving {} to {}", attempt.display(), valid.display()))?;
        Ok(valid)
    }
}

/// Whether the recording in `directory` reached its end.
fn ended(directory: &Path) -> bool {
    #[derive(Deserialize)]
    struct Meta {
        marks: Vec<super::Mark>,
    }
    std::fs::read(directory.join("meta.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Meta>(&bytes).ok())
        .is_some_and(|meta| meta.marks.iter().any(|mark| mark.name == DONE))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_owned()).collect()
    }

    #[test]
    fn repeats_alternate_the_arms_and_rotate_the_cases() {
        let plan = loads(&names(&["A", "B"]), &names(&["x", "y", "z"]), 4, false);
        let order: Vec<_> = plan
            .iter()
            .map(|load| format!("{}{} {}", load.number, load.arm, load.cases.concat()))
            .collect();
        assert_eq!(
            order,
            [
                "1A xyz", "2B xyz", "3B yzx", "4A yzx", "5A zxy", "6B zxy", "7B xyz", "8A xyz"
            ]
        );
    }

    #[test]
    fn cases_apart_are_loads_of_their_own() {
        let plan = loads(&names(&["A", "B"]), &names(&["x", "y"]), 2, true);
        let order: Vec<_> = plan
            .iter()
            .map(|load| format!("{}{} {}", load.number, load.arm, load.cases.concat()))
            .collect();
        assert_eq!(
            order,
            [
                "1A x", "2B x", "3A y", "4B y", "5B y", "6A y", "7B x", "8A x"
            ]
        );
    }

    #[test]
    fn the_arms_of_a_repeat_share_a_seed_that_no_other_repeat_has() {
        let seeds = |arms: &[&str], apart| -> Vec<u32> {
            let plan = loads(&names(arms), &names(&["x", "y"]), 2, apart);
            plan.iter().map(|load| load.seed).collect()
        };
        assert_eq!(seeds(&["A", "B"], false), [1, 1, 2, 2]);
        assert_eq!(seeds(&["A"], false), [1, 2]);
        // a case apart has a seed of its own in each repeat
        assert_eq!(seeds(&["A", "B"], true), [1, 1, 2, 2, 3, 3, 4, 4]);
    }

    #[test]
    fn one_arm_is_a_plan_too() {
        let plan = loads(&names(&["A"]), &names(&["x"]), 2, false);
        assert_eq!(plan.len(), 2);
        assert!(
            plan.iter()
                .all(|load| load.arm == "A" && load.cases == ["x"])
        );
    }

    fn setup() -> Setup {
        Setup {
            transport: "webtransport".into(),
            arm_on: "observer".into(),
            arms: vec![("A".into(), "abc".into())],
            server: "11".into(),
            cases: names(&["clean"]),
            case_file: "00".into(),
            base_domain: "example.invalid".into(),
        }
    }

    fn write_marks(directory: &Path, marks: &[&str]) {
        let marks: Vec<_> = marks
            .iter()
            .map(|name| super::super::Mark {
                name: (*name).to_owned(),
                w: 1.0,
            })
            .collect();
        let meta = serde_json::json!({ "marks": marks });
        std::fs::write(directory.join("meta.json"), meta.to_string()).unwrap();
    }

    #[test]
    fn a_resumed_run_skips_the_loads_that_reached_their_end() {
        let root = std::env::temp_dir().join(format!("replication-plan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let store = Store::open(&root, &setup()).unwrap();
        let plan = loads(&names(&["A"]), &names(&["clean"]), 2, false);

        let first = store.attempt(&plan[0]).unwrap();
        write_marks(&first, &["k=clean", "k=clean:done"]);
        assert!(!store.has(&plan[0]), "nothing accepted yet");
        // the first attempt was cut short; the second reached the end
        let second = store.attempt(&plan[0]).unwrap();
        assert_ne!(first, second);
        write_marks(&second, &["k=clean", "k=clean:done", DONE]);
        store.accept(&plan[0], &second).unwrap();

        let store = Store::open(&root, &setup()).unwrap();
        assert!(store.has(&plan[0]));
        assert!(!store.has(&plan[1]));
        assert!(first.join("meta.json").exists(), "an attempt is kept");

        for other in [
            Setup {
                arm_on: "sender".into(),
                ..setup()
            },
            Setup {
                server: "22".into(),
                ..setup()
            },
        ] {
            let refused = Store::open(&root, &other).err().unwrap().to_string();
            assert!(refused.contains("another setup"), "{refused}");
        }
        std::fs::remove_dir_all(&root).unwrap();
    }
}
