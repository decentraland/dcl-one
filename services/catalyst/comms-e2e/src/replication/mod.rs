//! `comms-e2e replication`: two live clients on a private stack, one moving and one watching, over
//! the networks and movement scripts of the shared case file, and what each of them drew.
//!
//! It records and says whether a recording counts; the measures are taken from the recordings by
//! the explorer's own tools (`local-harness/replication`).

pub mod gates;
mod load;
mod plan;
mod play;
mod recording;
mod web;

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::cases::{Case, Cases, SCENARIOS, Simulated, Step, any_hold};
use crate::engine::Transport;
use crate::fault::LinkProfile;
use crate::machine;
use crate::site::Site;
use crate::stand::Stand;

/// The script a live run plays for a case the simulated layers have scenarios of their own for.
const LIVE_SCRIPT: &str = "s62";
/// The case file's reference that says where the web clients meet.
const PLACE: &str = "local";

/// A client's console: one command, and its answer or why it failed.
pub trait Console: Sync {
    fn run(&self, line: &str, deadline: Duration) -> impl Future<Output = Result<String>> + Send;
}

/// A console answer that is JSON.
async fn query(console: &impl Console, line: &str) -> Result<Value> {
    let answer = console.run(line, Duration::from_secs(10)).await?;
    serde_json::from_str(answer.trim())
        .with_context(|| format!("`{line}` did not answer with JSON: {answer}"))
}

/// Where the client's player is, world metres.
async fn position(console: &impl Console) -> Result<[f64; 3]> {
    let state = query(console, "/world_state").await?;
    let axis = |index: usize| state["position"][index].as_f64();
    match (axis(0), axis(1), axis(2)) {
        (Some(x), Some(y), Some(z)) => Ok([x, y, z]),
        _ => bail!("the client's player has no position: {state}"),
    }
}

/// A moment of the recording, by name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mark {
    pub name: String,
    /// The wall clock, unix milliseconds.
    pub w: f64,
}

/// One build under comparison: `NAME=<path>[@<revision>]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Arm {
    pub name: String,
    /// The directory of a web build, or a headless explorer's binary.
    pub path: PathBuf,
    /// The revision the build must be of.
    pub revision: Option<String>,
}

impl std::str::FromStr for Arm {
    type Err = anyhow::Error;

    fn from_str(text: &str) -> Result<Self> {
        let (name, rest) = text
            .split_once('=')
            .context("an arm is NAME=<path>[@<revision>]")?;
        let plain = |c: char| c.is_ascii_alphanumeric() || "-_.".contains(c);
        ensure!(
            !name.is_empty() && name.chars().all(plain),
            "the arm name `{name}` names a directory: letters, digits, `-`, `_` and `.`"
        );
        // a path may hold an `@` too, a revision no separator
        let (path, revision) = match rest.rsplit_once('@') {
            Some((path, revision)) if !revision.contains(['/', '\\']) => {
                ensure!(
                    !revision.is_empty(),
                    "the arm {name} names no revision after @"
                );
                (path, Some(revision.to_owned()))
            }
            _ => (rest, None),
        };
        ensure!(!path.is_empty(), "the arm {name} has no path");
        Ok(Self {
            name: name.to_owned(),
            path: PathBuf::from(path),
            revision,
        })
    }
}

/// Which client runs the arm's build; the other one always runs the first arm's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, clap::ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum ArmOn {
    Observer,
    Sender,
    Both,
}

#[derive(Debug, Clone)]
pub struct Options {
    pub cases: PathBuf,
    /// Case names, each with another script after a `/` if asked.
    pub names: Vec<String>,
    pub transport: Transport,
    pub arms: Vec<Arm>,
    pub arm_on: ArmOn,
    pub repeats: u32,
    pub out: PathBuf,
    /// Attempts at one load before the run gives up.
    pub attempts: u32,
    pub base_domain: String,
    pub node: PathBuf,
    /// The web driver; this repository's unless given.
    pub driver: Option<PathBuf>,
    pub chrome: Option<PathBuf>,
}

/// A case as a live run plays it.
struct Played {
    /// What the marks and the plan call it: the name asked for.
    label: String,
    case: Case,
    script: String,
    steps: Vec<Step>,
    /// How long it records on after the script.
    after: Duration,
    /// How long a key its script taps stays down.
    tap: Duration,
}

impl Played {
    /// Finds `asked`, a case's name or `<case>/<script>`, and refuses what a live run cannot do.
    fn find(cases: &Cases, asked: &str, transport: Transport) -> Result<Self> {
        let (name, script) = match asked.split_once('/') {
            Some((name, script)) => (name, Some(script)),
            None => (asked, None),
        };
        let case = cases.case(name)?.clone();
        let script = match script {
            Some(script) => script,
            None if case.script == SCENARIOS => LIVE_SCRIPT,
            None => &case.script,
        }
        .to_owned();
        let steps = cases
            .scripts
            .get(&script)
            .with_context(|| format!("{asked}: no script `{script}`"))?
            .clone();
        ensure!(
            !case.real_realm,
            "{asked}: it is measured on a deployed realm, and this run has a private server"
        );
        ensure!(
            case.livekit
                .is_none_or(|profile| profile == LinkProfile::default()),
            "{asked}: it disturbs LiveKit, which this run does not relay"
        );
        ensure!(
            case.late_replies_pct
                .is_none_or(|Simulated(pct)| pct == 0.0),
            "{asked}: it sets `late_replies_pct`, which only the simulated layers can"
        );
        ensure!(
            case.hold.is_none() || any_hold(&steps),
            "{asked}: it holds a hop, and the script `{script}` has no step for that"
        );
        if transport == Transport::Enet {
            ensure!(
                !play::needs_keyboard(&steps),
                "{asked}: the script `{script}` presses keys, and a headless explorer has no \
                 keyboard: only scripts of `move_to` steps play there (try {name}/shuttle-6)"
            );
            ensure!(
                case.sender_fps.is_none(),
                "{asked}: it slows the sender down, and a headless explorer has no command for that"
            );
        }
        let after = if case.hold.is_some() {
            Duration::from_secs_f64(cases.after_hold_ms / 1000.0)
        } else {
            Duration::ZERO
        };
        Ok(Self {
            // one spelling, whatever letter case it was asked in
            label: match asked.split_once('/') {
                Some(_) => format!("{}/{script}", case.name),
                None => case.name.clone(),
            },
            case,
            script,
            steps,
            after,
            tap: Duration::from_secs_f64(cases.tap_ms / 1000.0),
        })
    }
}

/// An arm ready to start clients of.
struct Build {
    arm: Arm,
    /// The web build's server; a headless binary needs none.
    site: Option<Site>,
    /// The web build's own word, or what the command line says of a binary, with its digest: two
    /// builds made outside CI say the same of themselves.
    revision: String,
    /// The digest of its files ([`build_digest`]).
    digest: String,
}

impl Build {
    /// Refuses a build whose files are not those the run started with.
    async fn ensure_unchanged(&self) -> Result<()> {
        ensure!(
            build_digest(&self.arm.path).await? == self.digest,
            "the build of arm {} changed during the run",
            self.arm.name
        );
        Ok(())
    }
}

/// Everything the loads of a run share.
struct Rig {
    options: Options,
    played: Vec<Played>,
    builds: Vec<Build>,
    stand: Stand,
    /// The realm the web clients meet in.
    realm: String,
    /// The parcel the clients meet at.
    parcel: (i32, i32),
    server: Value,
}

fn transport_name(transport: Transport) -> &'static str {
    match transport {
        Transport::Enet => "enet",
        Transport::WebTransport => "webtransport",
    }
}

/// Runs every load that is not in `options.out` yet. Fails when one stays invalid after all its
/// attempts.
pub async fn run(options: Options) -> Result<()> {
    let web = options.transport == Transport::WebTransport;
    if web {
        machine::ensure_headed_platform()?;
    }
    ensure!(!options.arms.is_empty(), "name an --arm");
    for (index, arm) in options.arms.iter().enumerate() {
        ensure!(
            !options.arms[..index]
                .iter()
                .any(|other| other.name == arm.name),
            "two arms are named {}",
            arm.name
        );
    }
    let text = std::fs::read(&options.cases)
        .with_context(|| format!("reading {}", options.cases.display()))?;
    let cases = Cases::load(&options.cases)?;
    let played = options
        .names
        .iter()
        .map(|asked| Played::find(&cases, asked, options.transport))
        .collect::<Result<Vec<_>>>()?;
    ensure!(!played.is_empty(), "name a --case");
    for (index, one) in played.iter().enumerate() {
        ensure!(
            !played[..index].iter().any(|other| other.label == one.label),
            "the case {} is named twice",
            one.label
        );
    }
    let place = cases
        .references
        .get(PLACE)
        .with_context(|| format!("the case file has no `{PLACE}` reference to meet at"))?;
    let [x, y] = place.position;
    let realm = place
        .realm
        .clone()
        .with_context(|| format!("the `{PLACE}` reference names no realm"))?;

    let mut builds = Vec::new();
    for arm in &options.arms {
        builds.push(prepare(arm, web).await?);
    }
    let store = plan::Store::open(
        &options.out,
        &plan::Setup {
            transport: transport_name(options.transport).to_owned(),
            arm_on: serde_json::to_value(options.arm_on)?
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            arms: builds
                .iter()
                .map(|build| (build.arm.name.clone(), build.revision.clone()))
                .collect(),
            server: executable_digest()?,
            cases: played.iter().map(|one| one.label.clone()).collect(),
            case_file: hex::encode(Sha256::digest(&text)),
            base_domain: options.base_domain.clone(),
        },
    )?;
    let labels: Vec<String> = played.iter().map(|one| one.label.clone()).collect();
    let arms: Vec<String> = options.arms.iter().map(|arm| arm.name.clone()).collect();
    let loads = plan::loads(&arms, &labels, options.repeats, !web);

    let timer = machine::precise_timer();
    let stand = Stand::start().await?;
    let rig = Rig {
        server: serde_json::json!({
            "source": source_revision().await,
            "timer": timer,
        }),
        options,
        played,
        builds,
        stand,
        realm,
        parcel: (x, y),
    };
    finish(
        &store,
        &loads,
        rig.options.attempts,
        async |load, directory| {
            rig.stand.ensure_running()?;
            let refusals = rig.measure(load, directory).await?;
            // after the load, so that one a build changed under does not count either
            for build in &rig.builds {
                build.ensure_unchanged().await?;
            }
            Ok(refusals)
        },
    )
    .await
}

/// Measures every load that has no valid recording yet, each until `measure` finds nothing
/// against it. Fails when one does not count in `attempts` attempts.
#[allow(
    clippy::print_stderr,
    reason = "the run takes hours and says where it is"
)]
async fn finish(
    store: &plan::Store,
    loads: &[plan::Load],
    attempts: u32,
    measure: impl AsyncFn(&plan::Load, &Path) -> Result<Vec<String>>,
) -> Result<()> {
    for load in loads {
        let name = format!("load {} of {} ({})", load.number, loads.len(), load.arm);
        if store.has(load) {
            eprintln!("comms-e2e: {name}: done before");
            continue;
        }
        let mut valid = false;
        for attempt in 1..=attempts {
            let directory = store.attempt(load)?;
            eprintln!(
                "comms-e2e: {name}, attempt {attempt}: {}",
                directory.display()
            );
            let refusals = measure(load, &directory).await?;
            if refusals.is_empty() {
                let directory = store.accept(load, &directory)?;
                eprintln!("comms-e2e: {name}: valid, {}", directory.display());
                valid = true;
                break;
            }
            eprintln!("comms-e2e: {name}: does not count: {}", refusals.join("; "));
        }
        ensure!(
            valid,
            "{name} did not count in {attempts} attempts; the same command goes on from here"
        );
    }
    Ok(())
}

async fn prepare(arm: &Arm, web: bool) -> Result<Build> {
    if web {
        let site = Site::serve(&arm.path, arm.revision.as_deref())
            .await
            .with_context(|| format!("arm {}", arm.name))?;
        let digest = build_digest(&arm.path).await?;
        return Ok(Build {
            arm: arm.clone(),
            revision: format!("{} sha256:{}", site.revision, &digest[..16]),
            digest,
            site: Some(site),
        });
    }
    ensure!(
        arm.path.is_file(),
        "arm {}: {} is no headless explorer",
        arm.name,
        arm.path.display()
    );
    // a client started in a directory of its own must still find it
    let path = std::path::absolute(&arm.path)?;
    let digest = build_digest(&path).await?;
    Ok(Build {
        revision: format!(
            "{} sha256:{}",
            arm.revision.as_deref().unwrap_or("unstated"),
            &digest[..16]
        ),
        digest,
        arm: Arm {
            path,
            ..arm.clone()
        },
        site: None,
    })
}

/// A digest of the build at `path`: of a binary, or of every file under a directory with its path.
async fn build_digest(path: &Path) -> Result<String> {
    let root = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut files = Vec::new();
        let mut unread = vec![root.clone()];
        while let Some(path) = unread.pop() {
            if path.is_dir() {
                for entry in std::fs::read_dir(&path)? {
                    unread.push(entry?.path());
                }
            } else {
                files.push(path);
            }
        }
        files.sort();
        let mut digest = Sha256::new();
        for file in files {
            let content =
                std::fs::read(&file).with_context(|| format!("reading {}", file.display()))?;
            let name = file.strip_prefix(&root)?.to_string_lossy().into_owned();
            digest.update(serde_json::to_vec(&(name, content.len()))?);
            digest.update(content);
        }
        Ok(hex::encode(digest.finalize()))
    })
    .await?
}

/// SHA-256 of this executable. The Pulse server runs in it, and the repository's revision does not
/// tell two builds with changes of their own apart.
fn executable_digest() -> Result<String> {
    let path = std::env::current_exe()?;
    let bytes = std::fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

/// The commit this repository is at, with `+changes` when files differ from it: what the server
/// inside this process was built from, provided nothing was checked out since.
async fn source_revision() -> String {
    let git = async |arguments: &[&str]| {
        let output = tokio::process::Command::new("git")
            .arg("-C")
            .arg(Path::new(env!("DCL_ONE_ROOT")))
            .args(arguments)
            .output()
            .await
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
    };
    let Some(commit) = git(&["rev-parse", "HEAD"]).await else {
        return "unknown".to_owned();
    };
    match git(&["status", "--porcelain", "--", "services", "library"]).await {
        Some(changes) if changes.is_empty() => commit,
        _ => format!("{commit}+changes"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_arm_is_a_name_a_path_and_maybe_a_revision() {
        let arm = |text: &str| text.parse::<Arm>();
        let full = arm("A=C:/builds/x@1a2b+overlay").unwrap();
        assert_eq!(full.path, PathBuf::from("C:/builds/x"));
        assert_eq!(full.revision.as_deref(), Some("1a2b+overlay"));
        let at = arm("B=/builds/@scope/x").unwrap();
        assert_eq!(
            (at.path, at.revision),
            (PathBuf::from("/builds/@scope/x"), None)
        );
        for bad in ["A", "=x", "a/b=x", "A=", "A=x@"] {
            assert!(arm(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn two_web_builds_of_one_revision_are_told_apart() {
        let root = std::env::temp_dir().join(format!("replication-build-{}", std::process::id()));
        std::fs::create_dir_all(root.join("engine")).unwrap();
        let write = |file: &str, content: &str| std::fs::write(root.join(file), content).unwrap();
        write("index.html", "");
        write("build-info.json", r#"{"revision":"local"}"#);
        write("engine/page.wasm", "one");
        let arm = Arm {
            name: "B".into(),
            path: root.clone(),
            revision: Some("local".into()),
        };
        let first = prepare(&arm, true).await.unwrap();
        assert!(first.revision.starts_with("local sha256:"));
        first.ensure_unchanged().await.unwrap();
        assert_eq!(prepare(&arm, true).await.unwrap().revision, first.revision);

        write("engine/page.wasm", "two");
        let error = first.ensure_unchanged().await.unwrap_err().to_string();
        assert!(error.contains("arm B changed"), "{error}");
        assert_ne!(prepare(&arm, true).await.unwrap().revision, first.revision);
        std::fs::remove_dir_all(&root).unwrap();
    }

    const CASES: &str = r#"{
        "references": {},
        "after_hold_ms": 9000,
        "tap_ms": 120,
        "scripts": {
            "s62": [{"keys":["KeyW"],"ms":1}],
            "shuttle-6": [{"move_to":{"x":0,"z":24,"ms":4000}}],
            "j4p": [{"hold":true}]
        },
        "cases": [
            {"name":"clean","about":"","layers":[],"up":{},"down":{},"livekit":{},"tier":"near","script":"s62"},
            {"name":"n3","about":"","layers":[],"up":{},"down":{},"tier":"near","script":"scenarios"},
            {"name":"pause","about":"","layers":[],"up":{},"down":{},"hold":{"hop":"up","ms":500},"tier":"near","script":"j4p"},
            {"name":"weak","about":"","layers":[],"up":{},"down":{},"sender_fps":[10,20],"tier":"near","script":"shuttle-6"},
            {"name":"voice","about":"","layers":[],"up":{},"down":{},"livekit":{"delay_ms":50},"tier":"near","script":"s62"},
            {"name":"late","about":"","layers":["ci"],"up":{},"down":{},"late_replies_pct":23,"tier":"near","script":"s62"},
            {"name":"on-time","about":"","layers":["ci"],"up":{},"down":{},"late_replies_pct":0,"tier":"near","script":"s62"},
            {"name":"deployed","about":"","layers":[],"up":{},"down":{},"real_realm":true,"tier":"near","script":"s62"}
        ]}"#;

    #[test]
    fn a_case_is_played_with_its_script_or_the_one_asked_for() {
        let cases = Cases::parse(CASES).unwrap();
        let find = |asked: &str| Played::find(&cases, asked, Transport::WebTransport);
        let script = |asked: &str| {
            let played = find(asked).unwrap();
            (played.label, played.script)
        };
        assert_eq!(script("Clean"), ("clean".into(), "s62".into()));
        assert_eq!(script("n3"), ("n3".into(), "s62".into()));
        let shuttle = ("clean/shuttle-6".to_owned(), "shuttle-6".to_owned());
        assert_eq!(script("clean/shuttle-6"), shuttle);
        // only a case that holds a hop records on after its script
        assert_eq!(find("pause").unwrap().after, Duration::from_secs(9));
        assert_eq!(find("clean").unwrap().after, Duration::ZERO);
        assert_eq!(find("clean").unwrap().tap, Duration::from_millis(120));
        let refused = |asked: &str| find(asked).err().unwrap().to_string();
        assert!(refused("pause/s62").contains("no step"));
        assert!(refused("voice").contains("LiveKit"));
        assert!(refused("deployed").contains("deployed realm"));
        assert!(refused("late").contains("late_replies_pct"));
        assert!(find("on-time").is_ok());
        assert!(refused("clean/none").contains("no script"));
    }

    #[test]
    fn a_headless_client_refuses_a_script_of_keys_and_says_why() {
        let cases = Cases::parse(CASES).unwrap();
        let find = |asked: &str| Played::find(&cases, asked, Transport::Enet);
        let refused = find("clean").err().unwrap().to_string();
        assert!(refused.contains("no keyboard"), "{refused}");
        assert!(find("clean/shuttle-6").is_ok());
        let refused = find("weak").err().unwrap().to_string();
        assert!(refused.contains("slows the sender"), "{refused}");
        assert!(Played::find(&cases, "weak", Transport::WebTransport).is_ok());
    }

    #[tokio::test]
    async fn a_load_that_does_not_count_is_repeated_and_a_later_run_goes_on_after_it() {
        let root = std::env::temp_dir().join(format!("replication-run-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let setup = plan::Setup {
            transport: "enet".into(),
            arm_on: "both".into(),
            arms: Vec::new(),
            server: String::new(),
            cases: Vec::new(),
            case_file: String::new(),
            base_domain: String::new(),
        };
        let store = plan::Store::open(&root, &setup).unwrap();
        let loads = plan::loads(&["A".into(), "B".into()], &["clean".into()], 1, false);
        let measured = parking_lot::Mutex::new(Vec::new());
        // `bad` attempts at load 1 do not count; load 2 never does while `second` is false
        let run = async |bad: usize, second: bool| {
            measured.lock().clear();
            finish(&store, &loads, 3, async |load, directory| {
                measured.lock().push(load.number);
                let before = measured.lock().iter().filter(|n| **n == 1).count();
                if (load.number == 1 && before <= bad) || (load.number == 2 && !second) {
                    return Ok(vec!["too slow".to_owned()]);
                }
                let marks = [Mark {
                    name: plan::DONE.to_owned(),
                    w: 0.0,
                }];
                let meta = serde_json::json!({ "marks": marks });
                std::fs::write(directory.join("meta.json"), meta.to_string())?;
                Ok(Vec::new())
            })
            .await
        };
        let error = run(2, false).await.unwrap_err().to_string();
        assert!(error.contains("load 2 of 2"), "{error}");
        assert_eq!(*measured.lock(), [1, 1, 1, 2, 2, 2]);
        run(0, true).await.unwrap();
        assert_eq!(*measured.lock(), [2], "load 1 is done");
        let kept = std::fs::read_dir(root.join("attempts")).unwrap().count();
        assert_eq!(kept, 5, "every attempt that did not count");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
