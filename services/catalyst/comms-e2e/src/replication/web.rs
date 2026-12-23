//! The web client: a Chrome window the explorer's own `web-driver` runs, told what to do one JSON
//! line at a time.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;
use tokio::time::Instant;

use super::Console;

/// The driver, in this repository.
pub fn default_driver() -> PathBuf {
    Path::new(env!("DCL_ONE_ROOT"))
        .join("rendering/bevy-explorer/source/local-harness/web-driver/driver.mjs")
}

/// Chrome's switches for a measured window, past the driver's own: it renders at full rate
/// behind other windows, on the graphics card, without sound or first-run screens.
const CHROME: [&str; 12] = [
    "--disable-search-engine-choice-screen",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    "--password-store=basic",
    "--disable-hang-monitor",
    "--disable-background-mode",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-features=CalculateNativeWinOcclusion,LocalNetworkAccessChecks",
    "--autoplay-policy=no-user-gesture-required",
    "--force-high-performance-gpu",
    "--mute-audio",
];
/// Both windows fit side by side on a 1920 px wide screen.
const WINDOW: (u32, u32) = (853, 1019);
/// How long the page and its engine may take to load, and the player to arrive somewhere.
const LOADS: Duration = Duration::from_secs(180);
/// How long the driver may take to close Chrome and remove its profile.
const CLOSES: Duration = Duration::from_secs(20);
/// What the driver may take past a command's own timeout to say so.
const GRACE: Duration = Duration::from_secs(3);

/// Where a web client is told to go.
#[derive(Debug, Clone)]
pub struct Destination {
    pub realm: String,
    pub parcel: (i32, i32),
}

type Waiting = Arc<Mutex<Option<HashMap<u64, oneshot::Sender<Result<String, String>>>>>>;

pub struct Web {
    name: String,
    child: tokio::sync::Mutex<Child>,
    requests: tokio::sync::Mutex<Option<ChildStdin>>,
    /// Who waits for which answer; `None` once the driver has ended.
    waiting: Waiting,
    next: AtomicU64,
    log: PathBuf,
}

/// The driver's command line for the client at `place`, 0 or 1, from the left.
pub fn driver_command(
    node: &Path,
    driver: &Path,
    chrome: Option<&Path>,
    url: &str,
    place: u32,
) -> Command {
    let mut command = Command::new(node);
    command
        .arg(driver)
        .args(["--headed", "--start-screen", "--url", url])
        .arg(format!("--window-size={},{}", WINDOW.0, WINDOW.1))
        .arg(format!("--window-position={},0", place * (WINDOW.0 + 1)))
        .args(CHROME.iter().flat_map(|switch| ["--arg", switch]));
    if let Some(chrome) = chrome {
        command.arg("--chrome").arg(chrome);
    }
    command
}

#[derive(Deserialize)]
struct Answer {
    id: Option<u64>,
    ok: bool,
    #[serde(default)]
    output: Value,
    #[serde(default)]
    error: String,
}

impl Web {
    /// Starts the driver `command` describes. What it says besides answers goes to `log`.
    pub fn start(name: &str, mut command: Command, log: PathBuf) -> Result<Self> {
        let errors =
            std::fs::File::create(&log).with_context(|| format!("creating {}", log.display()))?;
        // not killed on drop: the driver closes Chrome and removes its profile once its input ends
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(errors)
            .spawn()
            .context("starting the web driver (is `node` on the PATH?)")?;
        let requests = child.stdin.take();
        let answers = child.stdout.take().context("the driver has no output")?;
        let waiting: Waiting = Arc::new(Mutex::new(Some(HashMap::new())));
        let readers = waiting.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(answers).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(answer) = serde_json::from_str::<Answer>(&line) else {
                    continue;
                };
                let asked = answer
                    .id
                    .and_then(|id| readers.lock().as_mut()?.remove(&id));
                if let Some(asked) = asked {
                    let _ = asked.send(if answer.ok {
                        Ok(match answer.output {
                            Value::String(text) => text,
                            Value::Null => String::new(),
                            other => other.to_string(),
                        })
                    } else {
                        Err(answer.error)
                    });
                }
            }
            // everyone still waiting learns that no answer comes
            readers.lock().take();
        });
        Ok(Self {
            name: name.to_owned(),
            child: tokio::sync::Mutex::new(child),
            requests: tokio::sync::Mutex::new(requests),
            waiting,
            next: AtomicU64::new(1),
            log,
        })
    }

    fn ended(&self) -> bool {
        self.waiting.lock().is_none()
    }

    fn gone(&self) -> anyhow::Error {
        let log = std::fs::read(&self.log).unwrap_or_default();
        let log = String::from_utf8_lossy(&log);
        let from = log.floor_char_boundary(log.len().saturating_sub(600));
        let tail = log[from..].trim();
        anyhow!("{}: the web driver ended: {tail}", self.name)
    }

    /// Goes through the start page as a player does, with real clicks: past the warning about the
    /// address's own servers, which this run's always gets, and in as a guest.
    pub async fn enter_as_guest(&self) -> Result<()> {
        let give_up = Instant::now() + LOADS;
        loop {
            if self
                .click("Play as guest", Duration::from_millis(500))
                .await
                .is_ok()
            {
                break;
            }
            let warned = self.click("Advanced", Duration::from_millis(500)).await;
            if warned.is_ok() {
                self.click("Continue anyway", Duration::from_secs(10))
                    .await?;
            }
            if self.ended() {
                return Err(self.gone());
            }
            if let Err(error) = warned
                && Instant::now() >= give_up
            {
                return Err(error.context(format!("{}: no start page to enter from", self.name)));
            }
        }
        self.until(LOADS, "in the world", |state| state["inWorld"] == true)
            .await?;
        Ok(())
    }

    /// Clicks the HUD button `name` once it can be clicked.
    async fn click(&self, name: &str, within: Duration) -> Result<()> {
        let button = |rest: Value| {
            let mut selector = json!({ "name": name, "role": "button" });
            if let (Some(selector), Value::Object(rest)) = (selector.as_object_mut(), rest) {
                selector.extend(rest);
            }
            selector
        };
        let ms = crate::casts::millis(within);
        let wait = button(json!({ "state": "actionable", "timeout": ms }));
        self.run(&format!("/hud_wait {wait}"), within + GRACE)
            .await?;
        let answer = self
            .run(&format!("/hud_click {}", button(json!({}))), GRACE * 4)
            .await?;
        if answer.contains("synthetic") {
            bail!("the click on {name} was not a real one: {answer}");
        }
        Ok(())
    }

    /// Polls `/world_state` until `holds`.
    async fn until(
        &self,
        within: Duration,
        what: &str,
        holds: impl Fn(&Value) -> bool,
    ) -> Result<Value> {
        let give_up = Instant::now() + within;
        loop {
            let state = super::query(self, "/world_state").await;
            match state {
                Ok(state) if holds(&state) => return Ok(state),
                Err(_) if self.ended() => return Err(self.gone()),
                state if Instant::now() >= give_up => bail!(
                    "{}: not {what} within {} s: {}",
                    self.name,
                    within.as_secs(),
                    state.map_or_else(|error| format!("{error:#}"), |state| state.to_string())
                ),
                _ => tokio::time::sleep(Duration::from_millis(500)).await,
            }
        }
    }

    /// Takes the player to `to`: a new guest does not always land where the address says.
    pub async fn go(&self, to: &Destination) -> Result<()> {
        for _ in 0..3 {
            let state = self
                .until(LOADS, "in the world", |s| s["inWorld"] == true)
                .await?;
            if !in_realm(&state, &to.realm) {
                self.arrive(&format!("/changerealm {}", to.realm), &state)
                    .await?;
            }
            // the scene's own spawn point may be on another of its parcels
            let (x, y) = to.parcel;
            self.run(
                &format!("/teleport {x} {y} --wait --timeout-seconds 90"),
                LOADS,
            )
            .await?;
            // the page's own start may still move a new player
            tokio::time::sleep(Duration::from_secs(3)).await;
            let state = super::query(self, "/world_state").await?;
            let scene = super::query(self, "/current_scene_state").await?;
            if state["inWorld"] == true
                && in_realm(&state, &to.realm)
                && scene["tick"].as_f64().is_some_and(|tick| tick > 0.0)
            {
                return Ok(());
            }
        }
        bail!(
            "{}: not in {} at {:?} after three tries",
            self.name,
            to.realm,
            to.parcel
        )
    }

    async fn arrive(&self, line: &str, before: &Value) -> Result<()> {
        let arrivals = before["arrivals"].as_f64().unwrap_or_default();
        self.run(line, LOADS).await?;
        self.until(LOADS, line, |state| {
            state["inWorld"] == true && state["arrivals"].as_f64().is_some_and(|n| n > arrivals)
        })
        .await?;
        Ok(())
    }

    /// Ends the driver, which closes Chrome and removes its profile.
    pub async fn close(&self) -> Result<()> {
        self.requests.lock().await.take();
        let mut child = self.child.lock().await;
        if tokio::time::timeout(CLOSES, child.wait()).await.is_ok() {
            return Ok(());
        }
        kill_tree(&mut child).await;
        bail!(
            "{}: the web driver did not close within {} s and was killed",
            self.name,
            CLOSES.as_secs()
        )
    }
}

/// Kills the driver and the Chrome under it.
async fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    if let Some(id) = child.id() {
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &id.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    let _ = child.kill().await;
}

/// Whether `/world_state` names the realm `wanted`: a world's name is the end of its address.
fn in_realm(state: &Value, wanted: &str) -> bool {
    let plain = |text: &str| text.trim().trim_end_matches('/').to_lowercase();
    let wanted = plain(wanted);
    ["realm", "realmName"].iter().any(|key| {
        state[key]
            .as_str()
            .map(plain)
            .is_some_and(|realm| realm == wanted || realm.ends_with(&format!("/world/{wanted}")))
    })
}

impl Console for Web {
    async fn run(&self, line: &str, deadline: Duration) -> Result<String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (asked, answer) = oneshot::channel();
        match self.waiting.lock().as_mut() {
            Some(waiting) => waiting.insert(id, asked),
            None => return Err(self.gone()),
        };
        let request =
            json!({ "id": id, "command": line, "timeout": crate::casts::millis(deadline) });
        let said = async {
            let mut requests = self.requests.lock().await;
            let requests = requests.as_mut().context("the web driver is closed")?;
            requests
                .write_all(format!("{request}\n").as_bytes())
                .await?;
            requests.flush().await?;
            anyhow::Ok(())
        };
        if let Err(error) = said.await {
            if let Some(waiting) = self.waiting.lock().as_mut() {
                waiting.remove(&id);
            }
            return Err(error.context(self.gone()));
        }
        match tokio::time::timeout(deadline + GRACE, answer).await {
            Ok(Ok(Ok(output))) => Ok(output),
            Ok(Ok(Err(refused))) => bail!("{}: {refused}", self.name),
            Ok(Err(_)) => Err(self.gone()),
            Err(_) => {
                if let Some(waiting) = self.waiting.lock().as_mut() {
                    waiting.remove(&id);
                }
                bail!(
                    "{}: `{line}` did not answer within {} ms",
                    self.name,
                    crate::casts::millis(deadline)
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, Write};

    /// Not a test of its own: the driver the tests below start, this same binary again. It
    /// answers as the real one does, and does what the command names.
    #[test]
    #[ignore = "the other tests run it as a process"]
    fn fake_driver() {
        if std::env::var_os("FAKE_WEB_DRIVER").is_none() {
            return;
        }
        let say = |line: String| {
            let mut out = std::io::stdout().lock();
            // the test harness has begun a line of its own
            writeln!(out, "\n{line}").unwrap();
            out.flush().unwrap();
        };
        let mut late = None;
        for line in std::io::stdin().lock().lines() {
            let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
            let (id, command) = (&request["id"], request["command"].as_str().unwrap());
            let ok = |output: Value| json!({ "id": id, "ok": true, "output": output }).to_string();
            match command {
                "/late" => late = Some(ok(json!("late"))),
                "/refuse" => say(json!({ "id": id, "ok": false, "error": "no such" }).to_string()),
                "/silent" => {}
                "/quit" => std::process::exit(1),
                "/stay" => std::thread::sleep(Duration::from_secs(600)),
                other => {
                    say(ok(json!(other)));
                    if let Some(late) = late.take() {
                        say(late);
                    }
                }
            }
        }
        std::fs::write(std::env::var_os("FAKE_WEB_DRIVER").unwrap(), "closed").unwrap();
    }

    fn start(name: &str) -> (Web, PathBuf) {
        let place = std::env::temp_dir().join(format!("web-{name}-{}", std::process::id()));
        let _ = std::fs::remove_file(&place);
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "replication::web::tests::fake_driver",
                "--exact",
                "--ignored",
                "--nocapture",
            ])
            .env("FAKE_WEB_DRIVER", &place);
        let web = Web::start(name, command, place.with_extension("log")).unwrap();
        (web, place)
    }

    const SOON: Duration = Duration::from_secs(20);

    #[tokio::test]
    async fn answers_reach_who_asked_in_any_order() {
        let (web, closed) = start("order");
        let (late, next) = tokio::join!(web.run("/late", SOON), async {
            // after the first, so the driver holds that answer back
            tokio::time::sleep(Duration::from_millis(50)).await;
            web.run("/next", SOON).await
        });
        assert_eq!(
            (late.unwrap(), next.unwrap()),
            ("late".into(), "/next".into())
        );
        let refused = web.run("/refuse", SOON).await.unwrap_err();
        assert!(refused.to_string().contains("no such"), "{refused}");
        web.close().await.unwrap();
        assert_eq!(std::fs::read_to_string(&closed).unwrap(), "closed");
        assert!(web.run("/next", SOON).await.is_err(), "closed");
    }

    #[tokio::test]
    async fn no_answer_is_an_error_in_time_and_later_ones_still_come() {
        let (web, _) = start("silent");
        let error = web
            .run("/silent", Duration::from_millis(10))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("did not answer"), "{error}");
        assert_eq!(web.run("/next", SOON).await.unwrap(), "/next");
        web.close().await.unwrap();
    }

    #[tokio::test]
    async fn a_driver_that_ends_fails_everyone_who_waits() {
        let (web, _) = start("quit");
        let (waited, _) = tokio::join!(web.run("/silent", SOON), web.run("/quit", SOON));
        let error = waited.unwrap_err();
        assert!(
            error.to_string().contains("the web driver ended"),
            "{error}"
        );
        assert!(web.ended());
    }

    #[test]
    fn a_worlds_name_is_the_end_of_its_address() {
        let state =
            json!({ "realm": "https://worlds.example/world/Name.dcl.eth/", "realmName": "x" });
        assert!(in_realm(&state, "name.dcl.eth"));
        assert!(in_realm(&state, "X"));
        assert!(!in_realm(&state, "other.dcl.eth"));
    }

    #[test]
    fn the_windows_stand_side_by_side() {
        let node = Path::new("node");
        let line = |place| {
            let command = driver_command(node, Path::new("driver.mjs"), None, "http://a/", place);
            format!("{:?}", command.as_std())
        };
        assert!(line(0).contains("--window-position=0,0"), "{}", line(0));
        assert!(line(1).contains("--window-position=854,0"), "{}", line(1));
        assert!(line(0).contains("--headed"));
    }
}
