//! One load: both clients started, placed, recorded through every case, and judged.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, ensure};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};

use super::plan::{DONE, Load};
use super::play::{Lateness, Player};
use super::recording::{Recorder, Recording};
use super::web::{Destination, Web, default_driver, driver_command};
use super::{ArmOn, Build, Console, Mark, Played, Rig, gates, position, query, transport_name};
use crate::cases::{Case, Hold, Step, Tier};
use crate::casts::{f32_from_i32, u64_f64, usize_f64};
use crate::engine::{Ctx, Transport};
use crate::explorer::{Explorer, ExplorerOptions};
use crate::fault::{
    Counters, Direction, Fault, FaultLink, LinkProfile, WireBandwidth, WireSnapshot,
};
use crate::machine;
use crate::stack::ExplorerTarget;

const PARCEL_M: f64 = 16.0;
/// How far the observer stands when the case does not say.
const NEAR_M: f64 = 17.0;
const MID_M: f64 = 45.0;
/// How many parcels away the observer is taken for the far tier, on the web: past what a walk
/// takes, and still inside the server's area of interest.
const FAR_PARCELS: i32 = 12;
/// How far to the side of the sender's track the observer stands.
const ASIDE_M: f64 = 12.0;
const SETTLE: Duration = Duration::from_secs(5);
const DRAIN_EVERY: Duration = Duration::from_secs(2);
/// What a held burst sets off in the observer's playback lasts up to several seconds.
const AFTER_HOLD: Duration = Duration::from_secs(9);
/// A hold is short and its effect depends on where in a stride it falls: it is played this often.
const HOLD_TIMES: usize = 3;
/// A client may take a stop this long for a lost connection.
const RECONNECT_MS: f64 = 1000.0;
const COMMAND: Duration = Duration::from_secs(15);
const MOVE: Duration = Duration::from_secs(60);

enum Client {
    Web(Web),
    Headless(Explorer),
}

impl Console for Client {
    async fn run(&self, line: &str, deadline: Duration) -> Result<String> {
        match self {
            Client::Web(web) => web.run(line, deadline).await,
            Client::Headless(explorer) => {
                let answer = explorer.command(line, deadline).await?;
                ensure!(answer.ok, "{}: {}", explorer.name(), answer.output);
                Ok(answer.output)
            }
        }
    }
}

impl Client {
    async fn close(self) -> Result<()> {
        match self {
            Client::Web(web) => web.close().await,
            Client::Headless(explorer) => {
                explorer.stop().await;
                Ok(())
            }
        }
    }
}

/// Something of the sender (`a`) and of the observer (`b`), as the recordings are named.
#[derive(Debug, Clone, Default, Serialize)]
struct Pair<T> {
    a: T,
    b: T,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaseRecord {
    label: String,
    case: String,
    script: String,
    up: LinkProfile,
    down: LinkProfile,
    hold_ms: Option<f64>,
    tier: Tier,
    /// Between the two players as the script started.
    distance_m: f64,
    keys: Lateness,
    wire: Pair<WireBandwidth>,
    /// `/pulse_state` as the script ended; its `resyncs` are those of the last 60 s.
    pulse: Pair<Value>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Meta {
    load: u32,
    seed: u32,
    arm: String,
    arm_on: String,
    transport: &'static str,
    /// The arm and the build's revision of each client.
    clients: Pair<Value>,
    server: Value,
    realm: String,
    parcel: (i32, i32),
    started_at: String,
    finished_at: String,
    machine: Option<gates::Machine>,
    cases: Vec<CaseRecord>,
    marks: Vec<Mark>,
    replies: Value,
    /// The links' counters over the whole load.
    links: Pair<Option<Counters>>,
    drawn: Vec<gates::Client>,
    warnings: Vec<String>,
    /// Why the load does not count.
    refusals: Vec<String>,
}

fn wall_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |wall| wall.as_secs_f64() * 1000.0)
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

impl Rig {
    /// Runs `load` into `directory` and says why it does not count, if it does not. An error is
    /// one a further attempt would not mend.
    pub(super) async fn measure(&self, load: &Load, directory: &Path) -> Result<Vec<String>> {
        let meta = Mutex::new(Meta {
            load: load.number,
            seed: load.number,
            arm: load.arm.clone(),
            arm_on: serde_json::to_value(self.options.arm_on)?
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            transport: transport_name(self.options.transport),
            server: self.server.clone(),
            parcel: self.parcel,
            started_at: now(),
            replies: json!({}),
            ..Meta::default()
        });
        let save = || -> Result<()> {
            let text = serde_json::to_vec_pretty(&*meta.lock())?;
            Ok(std::fs::write(directory.join("meta.json"), text)?)
        };
        let machine = gates::Machine {
            processor: machine::processor_busy(Duration::from_secs(3)).await,
            graphics: machine::graphics_busy().await,
        };
        {
            let mut meta = meta.lock();
            meta.machine = Some(machine);
            meta.warnings = machine.warnings();
            meta.refusals = machine.refusals();
        }
        if meta.lock().refusals.is_empty()
            && let Err(error) = self.record(load, directory, &meta).await
        {
            meta.lock().refusals.push(format!("{error:#}"));
        } else if !meta.lock().refusals.is_empty() {
            // what made the machine busy may pass
            save()?;
            tokio::time::sleep(Duration::from_secs(20)).await;
        }
        let refusals = {
            let mut meta = meta.lock();
            meta.finished_at = now();
            // a load that does not count must not look finished to a resumed run
            if !meta.refusals.is_empty() {
                meta.marks.retain(|mark| mark.name != DONE);
            }
            meta.refusals.clone()
        };
        save()?;
        Ok(refusals)
    }

    fn build(&self, arm: &str) -> Result<&Build> {
        self.builds
            .iter()
            .find(|build| build.arm.name == arm)
            .with_context(|| format!("no arm {arm}"))
    }

    /// Starts both clients, plays every case and closes them, whatever came of it.
    async fn record(&self, load: &Load, directory: &Path, meta: &Mutex<Meta>) -> Result<()> {
        let first = self.builds.first().context("no arm")?;
        let arm = self.build(&load.arm)?;
        let (sender, observer) = match self.options.arm_on {
            ArmOn::Observer => (first, arm),
            ArmOn::Sender => (arm, first),
            ArmOn::Both => (arm, arm),
        };
        let describe = |build: &Build| json!({ "arm": build.arm.name, "revision": build.revision });
        meta.lock().clients = Pair {
            a: describe(sender),
            b: describe(observer),
        };
        let ctx = Ctx::new_on(
            Arc::new(self.stand.stack()?),
            &format!("load-{}", load.number),
            "clients",
            0,
            u64::from(load.number),
            directory.to_owned(),
            self.options.transport,
        );
        let server = match self.options.transport {
            Transport::Enet => self.stand.enet,
            Transport::WebTransport => self.stand.webtransport,
        };
        let listen = "127.0.0.1:0".parse()?;
        let links = Pair {
            a: FaultLink::udp(&ctx, "sender", listen, server).await?,
            b: FaultLink::udp(&ctx, "observer", listen, server).await?,
        };
        // one after the other: two engines compiling at once take longer than in turn
        let a = self.start(&ctx, sender, &links.a, "sender", 0).await?;
        let b = match self.start(&ctx, observer, &links.b, "observer", 1).await {
            Ok(b) => b,
            Err(error) => {
                let _ = a.close().await;
                return Err(error);
            }
        };
        let clients = Pair { a, b };
        let played = self.play(load, directory, meta, &links, &clients).await;
        meta.lock().links = Pair {
            a: Some(links.a.counters()),
            b: Some(links.b.counters()),
        };
        let (a, b) = tokio::join!(clients.a.close(), clients.b.close());
        for closed in [a, b] {
            if let Err(error) = closed {
                meta.lock().warnings.push(format!("{error:#}"));
            }
        }
        played
    }

    async fn start(
        &self,
        ctx: &Ctx,
        build: &Build,
        link: &FaultLink,
        name: &str,
        place: u32,
    ) -> Result<Client> {
        let client = match &build.site {
            Some(site) => {
                let mut url = url::Url::parse(&format!("http://{}/", site.address))?;
                url.query_pairs_mut()
                    .append_pair("baseDomain", &self.options.base_domain)
                    .append_pair("realm", &self.realm)
                    .append_pair("position", &format!("{},{}", self.parcel.0, self.parcel.1))
                    .append_pair("pulseServer", &link.address().to_string())
                    .append_pair("pulseCertificateHash", &self.stand.certificate_hash)
                    .append_key_only("preview");
                let driver = self.options.driver.clone().unwrap_or_else(default_driver);
                let command = driver_command(
                    &self.options.node,
                    &driver,
                    self.options.chrome.as_deref(),
                    url.as_str(),
                    place,
                );
                let log = ctx.work_dir().join(format!("{name}.log"));
                std::fs::create_dir_all(ctx.work_dir())?;
                let web = Web::start(name, command, log)?;
                let entered = async {
                    web.enter_as_guest().await?;
                    web.go(&Destination {
                        realm: self.realm.clone(),
                        parcel: self.parcel,
                    })
                    .await
                };
                if let Err(error) = entered.await {
                    let _ = web.close().await;
                    return Err(error);
                }
                Client::Web(web)
            }
            None => Client::Headless(self.start_headless(ctx, build, link, name, place).await?),
        };
        let ready = async {
            if self.options.transport == Transport::WebTransport {
                client.run("/session_graphics fps 60", COMMAND).await?;
            }
            authenticated(&client).await
        };
        if let Err(error) = ready.await {
            let _ = client.close().await;
            return Err(error.context(name.to_owned()));
        }
        Ok(client)
    }

    async fn start_headless(
        &self,
        ctx: &Ctx,
        build: &Build,
        link: &FaultLink,
        name: &str,
        place: u32,
    ) -> Result<Explorer> {
        let mut stack = self.stand.stack()?;
        let api = self.stand.api;
        stack.explorer = Some(ExplorerTarget {
            binary: build.arm.path.clone(),
            // no scenes, wearables or other services: the players alone
            arguments: ["--preview", "--tick-hz", "60", "--portables="]
                .into_iter()
                .map(str::to_owned)
                .chain(["--base-domain", "example.invalid", "--gateway"].map(str::to_owned))
                .chain([format!("http://{api}")])
                .collect(),
            api_front: api,
            pulse_front: link.address(),
            livekit_signal: None,
            livekit_media: None,
        });
        let ctx = Ctx::new_on(
            Arc::new(stack),
            ctx.run_id(),
            "clients",
            0,
            ctx.seed(),
            // the same directory as the other client's
            ctx.work_dir()
                .parent()
                .context("no load directory")?
                .to_owned(),
            Transport::Enet,
        );
        let options = ExplorerOptions {
            // wallets of their own in every load
            wallet_seed: ctx.seed() * 2 + u64::from(place),
            position: self.parcel,
            ..ExplorerOptions::default()
        };
        Explorer::start_measurement(&ctx, name, options, api, link.address()).await
    }

    async fn play(
        &self,
        load: &Load,
        directory: &Path,
        meta: &Mutex<Meta>,
        links: &Pair<FaultLink>,
        clients: &Pair<Client>,
    ) -> Result<()> {
        let Pair { a, b } = clients;
        let (a_world, b_world) =
            tokio::try_join!(query(a, "/world_state"), query(b, "/world_state"))?;
        let wallet = |world: &Value| {
            let wallet = world["address"].as_str().map(str::to_owned);
            wallet.context("a client has no wallet")
        };
        let (a_wallet, b_wallet) = (wallet(&a_world)?, wallet(&b_world)?);
        ensure!(a_wallet != b_wallet, "both clients have one wallet");
        ensure!(
            a_world["realmName"] == b_world["realmName"],
            "the clients are in two realms: {} and {}",
            a_world["realmName"],
            b_world["realmName"]
        );
        {
            let mut meta = meta.lock();
            meta.realm = a_world["realmName"]
                .to_string()
                .trim_matches('"')
                .to_owned();
            meta.replies["aWallet"] = json!(a_wallet);
            meta.replies["bWallet"] = json!(b_wallet);
        }

        let mut placed = Placed::default();
        let played: Vec<&Played> = load
            .cases
            .iter()
            .filter_map(|label| self.played.iter().find(|one| one.label == *label))
            .collect();
        let first = played.first().context("no case")?;
        Track::of(&first.case, self.parcel).place_sender(a).await?;
        placed.observer(b, first, self.parcel).await?;
        sees(b, &a_wallet).await?;
        tokio::time::sleep(SETTLE).await;

        let recorders = Pair {
            a: Recorder::start(a, directory.join("a.jsonl"), &b_wallet).await?,
            b: Recorder::start(b, directory.join("b.jsonl"), &a_wallet).await?,
        };
        let mark = |name: &str| {
            meta.lock().marks.push(Mark {
                name: name.to_owned(),
                w: wall_ms(),
            });
        };
        let cases = async {
            for one in &played {
                let times = if one.case.hold.is_some() {
                    HOLD_TIMES
                } else {
                    1
                };
                for time in 0..times {
                    let label = if times > 1 {
                        format!("{}#{time}", one.label)
                    } else {
                        one.label.clone()
                    };
                    placed.observer(b, one, self.parcel).await?;
                    let record = play_case(one, &label, self.parcel, links, clients, &mark)
                        .await
                        .with_context(|| label.clone())?;
                    meta.lock().cases.push(record);
                }
            }
            mark(DONE);
            anyhow::Ok(())
        };
        let draining = async {
            loop {
                tokio::time::sleep(DRAIN_EVERY).await;
                tokio::try_join!(recorders.a.drain(a), recorders.b.drain(b))?;
            }
        };
        let ended: Result<()> = tokio::select! {
            ended = cases => ended,
            failed = draining => failed,
        };
        // what was recorded up to a failure is kept too
        let (a_recording, b_recording) = tokio::join!(recorders.a.stop(a), recorders.b.stop(b));
        ended?;
        let recordings = Pair {
            a: a_recording.context("the sender's recording")?,
            b: b_recording.context("the observer's recording")?,
        };
        self.judge(&mut meta.lock(), &played, links, &recordings);
        Ok(())
    }

    /// Notes what the recordings and links say of the load, and why it does not count.
    fn judge(
        &self,
        meta: &mut Meta,
        played: &[&Played],
        links: &Pair<FaultLink>,
        recordings: &Pair<Recording>,
    ) {
        let may_reconnect = |hop: fn(&Played) -> bool| played.iter().any(|one| hop(one));
        let slowed: Vec<(f64, f64)> = meta
            .cases
            .iter()
            .filter(|record| {
                played
                    .iter()
                    .any(|one| one.case.name == record.case && one.case.sender_fps.is_some())
            })
            .filter_map(|record| window(&meta.marks, &record.label))
            .collect();
        let in_none = |wall: f64| {
            !slowed
                .iter()
                .any(|(from, to)| (*from..=*to).contains(&wall))
        };
        let wire = |of: fn(&Pair<WireBandwidth>) -> WireBandwidth| {
            let cases = meta.cases.iter();
            cases
                .map(|record| (record.label.clone(), of(&record.wire)))
                .collect::<Vec<_>>()
        };
        let drawn = vec![
            gates::Client {
                name: "sender",
                frames: recordings.a.frames.len() as u64,
                fps: recordings.a.fps(in_none),
                dropped: recordings.a.dropped,
                flows: links.a.counters().flows,
                may_reconnect: may_reconnect(|one| {
                    stops(&one.case.up, one.case.hold, Direction::Uplink)
                }),
                wire: wire(|pair| pair.a),
            },
            gates::Client {
                name: "observer",
                frames: recordings.b.frames.len() as u64,
                fps: recordings.b.fps(|_| true),
                dropped: recordings.b.dropped,
                flows: links.b.counters().flows,
                may_reconnect: may_reconnect(|one| {
                    stops(&one.case.down, one.case.hold, Direction::Downlink)
                }),
                wire: wire(|pair| pair.b),
            },
        ];
        let mut refusals: Vec<String> = drawn.iter().flat_map(gates::Client::refusals).collect();
        for record in &meta.cases {
            let (Some(one), Some((from, to))) = (
                played
                    .iter()
                    .find(|one| one.case.name == record.case && one.script == record.script),
                window(&meta.marks, &record.label),
            ) else {
                refusals.push(format!("{}: its marks are missing", record.label));
                continue;
            };
            refusals.extend(
                single_speed(&one.steps, &recordings.a, from, to)
                    .map(|why| format!("{}: {why}", record.label)),
            );
        }
        meta.drawn = drawn;
        meta.refusals.extend(refusals);
    }
}

/// A hop's delay and jitter alone.
fn steady(profile: &LinkProfile) -> LinkProfile {
    LinkProfile {
        delay_ms: profile.delay_ms,
        jitter_ms: profile.jitter_ms,
        jitter: profile.jitter,
        ..LinkProfile::default()
    }
}

/// Whether a hop stops for so long that its client may connect again.
fn stops(profile: &LinkProfile, hold: Option<Hold>, direction: Direction) -> bool {
    profile.stall.is_some_and(|stall| stall.ms >= RECONNECT_MS)
        || hold.is_some_and(|hold| hold.hop.direction() == direction && hold.ms >= RECONNECT_MS)
}

/// When the case labelled `label` began and ended.
fn window(marks: &[Mark], label: &str) -> Option<(f64, f64)> {
    let at = |name: String| {
        marks
            .iter()
            .find(|mark| mark.name == name)
            .map(|mark| mark.w)
    };
    Some((at(format!("k={label}"))?, at(format!("k={label}:done"))?))
}

/// Why the sender's movement is not what a script of timed moves asked for: another speed, or
/// too few frames of it. A script with keys, or with moves of several speeds, is not judged.
fn single_speed(steps: &[Step], sender: &Recording, from: f64, to: f64) -> Option<String> {
    let mut at = (0.0, 0.0);
    let mut speeds = Vec::new();
    let mut lasts = 0.0;
    for step in steps {
        if super::play::needs_keyboard(std::slice::from_ref(step)) || !step.during.is_empty() {
            return None;
        }
        let Some(move_to) = step.move_to else {
            continue;
        };
        if move_to.ms <= 0.0 {
            return None;
        }
        let seconds = move_to.ms / 1000.0;
        speeds.push((move_to.x - at.0).hypot(move_to.z - at.1) / seconds);
        lasts += seconds;
        at = (move_to.x, move_to.z);
    }
    let wanted = *speeds.first()?;
    if speeds.iter().any(|speed| (speed - wanted).abs() > 0.01) {
        return None;
    }
    let (speed, frames) = sender.speed(from, to);
    if (speed - wanted).abs() > wanted * 0.1 {
        return Some(format!(
            "the sender moved at {speed:.2} m/s, not {wanted:.2}"
        ));
    }
    // half of what 60 frames a second give
    if usize_f64(frames) < lasts * 30.0 {
        return Some(format!("only {frames} frames of {lasts:.0} s of movement"));
    }
    None
}

/// Where the sender starts every script, and which way it faces.
struct Track {
    start: [f64; 3],
    look_at: [f64; 3],
}

impl Track {
    /// The track of `case`: its own, or the one at `parcel`, where forward is north.
    fn of(case: &Case, parcel: (i32, i32)) -> Self {
        if let Some(own) = case.start {
            return Self {
                start: own.at,
                look_at: own.look_at,
            };
        }
        let metres = |parcel: i32| f64::from(f32_from_i32(parcel)) * PARCEL_M + 40.0;
        let (x, z) = (metres(parcel.0), metres(parcel.1));
        Self {
            start: [x, 0.0, z],
            look_at: [x, 1.0, z + 100.0],
        }
    }

    async fn place_sender(&self, client: &Client) -> Result<()> {
        client.run(&place(self.start, self.look_at), MOVE).await?;
        Ok(())
    }

    /// Where the observer stands `distance` metres from the sender's start, to the right of its
    /// way, and the point of the way it faces.
    fn beside(&self, distance: f64) -> ([f64; 3], [f64; 3]) {
        let [x, y, z] = self.start;
        let (east, north) = (self.look_at[0] - x, self.look_at[2] - z);
        let length = east.hypot(north).max(f64::EPSILON);
        let (east, north) = (east / length, north / length);
        let aside = ASIDE_M.min(distance);
        let ahead = (distance * distance - aside * aside).max(0.0).sqrt();
        let (x, z) = (x + ahead * east, z + ahead * north);
        ([x + aside * north, y, z - aside * east], [x, y + 1.0, z])
    }
}

fn place([x, y, z]: [f64; 3], [to_x, to_y, to_z]: [f64; 3]) -> String {
    format!("/move_player_to {x} {y} {z} --camera-target {to_x} {to_y} {to_z} --wait")
}

/// Where the observer was put last.
#[derive(Default)]
struct Placed {
    at: Option<(Tier, f64, [f64; 3])>,
}

impl Placed {
    async fn observer(
        &mut self,
        client: &Client,
        played: &Played,
        parcel: (i32, i32),
    ) -> Result<()> {
        let tier = played.case.tier;
        let distance = played.case.distance_m.unwrap_or(match tier {
            Tier::Near => NEAR_M,
            Tier::Mid => MID_M,
            Tier::Far => f64::from(FAR_PARCELS) * PARCEL_M,
        });
        let track = Track::of(&played.case, parcel);
        let at = (tier, distance, track.start);
        if self.at == Some(at) {
            return Ok(());
        }
        let web = matches!(client, Client::Web(_));
        let teleport = |y: i32| format!("/teleport {} {y} --wait --timeout-seconds 90", parcel.0);
        let arrives = Duration::from_secs(100);
        if web && tier == Tier::Far {
            // far off, the scene there must load first
            client
                .run(&teleport(parcel.1 + FAR_PARCELS), arrives)
                .await?;
        } else {
            if web && self.at.is_some_and(|(tier, ..)| tier == Tier::Far) {
                client.run(&teleport(parcel.1), arrives).await?;
            }
            let (stands, faces) = track.beside(distance);
            client.run(&place(stands, faces), MOVE).await?;
        }
        self.at = Some(at);
        tokio::time::sleep(Duration::from_secs(2)).await;
        Ok(())
    }
}

/// Plays one case on the networks it names, and puts the clean ones back.
async fn play_case(
    one: &Played,
    label: &str,
    parcel: (i32, i32),
    links: &Pair<FaultLink>,
    clients: &Pair<Client>,
    mark: &(dyn Fn(&str) + Sync),
) -> Result<CaseRecord> {
    let Pair { a, b } = clients;
    let case = &one.case;
    if let Some([from, to]) = case.sender_fps {
        let fps = ((from + to) / 2.0).round();
        a.run(&format!("/session_graphics fps {fps}"), COMMAND)
            .await?;
    }
    let track = Track::of(case, parcel);
    track.place_sender(a).await?;
    // the observer's playback adapts to the path's delay before the script starts; what the case
    // times or draws from there on starts with it
    links
        .a
        .set(Direction::Uplink, Fault::Path(steady(&case.up)));
    links
        .b
        .set(Direction::Downlink, Fault::Path(steady(&case.down)));
    tokio::time::sleep(Duration::from_secs(3)).await;
    let (start, observer) = tokio::try_join!(position(a), position(b))?;
    let off = (start[0] - track.start[0]).hypot(start[2] - track.start[2]);
    ensure!(off < 2.0, "the sender stands {off:.1} m from its start");

    links.a.set(Direction::Uplink, Fault::Path(case.up));
    links.b.set(Direction::Downlink, Fault::Path(case.down));
    let before = snapshots(links)?;
    mark(&format!("k={label}"));
    let step_mark = |name: &str| mark(&format!("{label}:{name}"));
    let hold = || {
        let hold = case.hold.context("the case holds no hop")?;
        let direction = hold.hop.direction();
        let link = if direction == Direction::Uplink {
            &links.a
        } else {
            &links.b
        };
        let lasts = Duration::from_secs_f64(hold.ms / 1000.0);
        link.hold(direction, Duration::ZERO, lasts)
    };
    let player = Player {
        console: a,
        start,
        observer,
        mark: &step_mark,
        hold: &hold,
    };
    let keys = player.play(&one.steps).await?;
    if case.hold.is_some() {
        tokio::time::sleep(AFTER_HOLD).await;
    }
    mark(&format!("k={label}:done"));
    let after = snapshots(links)?;
    links.a.set(Direction::Uplink, Fault::Pass);
    links.b.set(Direction::Downlink, Fault::Pass);
    if case.sender_fps.is_some() {
        a.run("/session_graphics fps 60", COMMAND).await?;
    }
    let (pulse_a, pulse_b) = tokio::try_join!(query(a, "/pulse_state"), query(b, "/pulse_state"))?;
    Ok(CaseRecord {
        label: label.to_owned(),
        case: case.name.clone(),
        script: one.script.clone(),
        up: case.up,
        down: case.down,
        hold_ms: case.hold.map(|hold| hold.ms),
        tier: case.tier,
        distance_m: (start[0] - observer[0]).hypot(start[2] - observer[2]),
        keys,
        wire: Pair {
            a: after.a.bandwidth_since(before.a)?,
            b: after.b.bandwidth_since(before.b)?,
        },
        pulse: Pair {
            a: pulse_a,
            b: pulse_b,
        },
    })
}

fn snapshots(links: &Pair<FaultLink>) -> Result<Pair<WireSnapshot>> {
    Ok(Pair {
        a: links.a.wire_snapshot()?,
        b: links.b.wire_snapshot()?,
    })
}

/// Waits until the client's Pulse session is up.
async fn authenticated(client: &Client) -> Result<()> {
    wait("the Pulse session", async || {
        let state = query(client, "/pulse_state").await?;
        ensure!(
            state["state"] == "authenticated",
            "Pulse is {}",
            state["state"]
        );
        Ok(())
    })
    .await
}

/// Waits until the observer draws the player of `wallet`.
async fn sees(observer: &Client, wallet: &str) -> Result<()> {
    wait("the observer to see the sender", async || {
        observer
            .run(&format!("/movement_profile {wallet}"), COMMAND)
            .await?;
        let seen = query(observer, "/foreign_movement").await?;
        let same = seen["wallet"]
            .as_str()
            .is_some_and(|seen| seen.eq_ignore_ascii_case(wallet));
        ensure!(same && seen["position"].is_array(), "it reports {seen}");
        Ok(())
    })
    .await
}

async fn wait(what: &str, holds: impl AsyncFn() -> Result<()>) -> Result<()> {
    let within = Duration::from_secs(120);
    let give_up = tokio::time::Instant::now() + within;
    loop {
        match holds().await {
            Ok(()) => return Ok(()),
            Err(error) if tokio::time::Instant::now() >= give_up => {
                return Err(anyhow!("{error:#}")
                    .context(format!("waited {} s for {what}", u64_f64(within.as_secs()))));
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cases::Hop;
    use crate::replication::recording::Frame;

    #[test]
    fn the_observer_stands_as_far_as_the_case_says() {
        let case = |start: &str| -> Case {
            serde_json::from_str(&format!(
                r#"{{"name":"x","about":"","layers":[],"up":{{}},"down":{{}},"tier":"near",
                    "script":"x"{start}}}"#
            ))
            .unwrap()
        };
        let track = Track::of(&case(""), (20, 40));
        assert_eq!(track.start, [360.0, 0.0, 680.0]);
        for distance in [5.0, 17.0, 45.0, 158.0] {
            let ([x, _, z], _) = track.beside(distance);
            let stands = (x - 360.0).hypot(z - 680.0);
            assert!((stands - distance).abs() < 1e-9, "{stands}");
            assert!(x > 360.0 && z >= 680.0, "to the right of the way north");
        }
        let own = r#","start":{"at":[456,4.7,668],"look_at":[356,4.7,668]}"#;
        let west = Track::of(&case(own), (20, 40));
        let ([x, _, z], _) = west.beside(17.0);
        assert!(
            x < 456.0 && z > 668.0,
            "to the right of the way west: {x} {z}"
        );
    }

    #[test]
    fn only_a_long_stop_of_its_own_hop_excuses_a_client_that_connects_again() {
        let quiet = LinkProfile::default();
        let hold = |ms| Some(Hold { hop: Hop::Up, ms });
        assert!(!stops(&quiet, None, Direction::Uplink));
        assert!(!stops(&quiet, hold(500.0), Direction::Uplink));
        assert!(stops(&quiet, hold(2000.0), Direction::Uplink));
        assert!(!stops(&quiet, hold(2000.0), Direction::Downlink));
    }

    fn walk(speed: f64, every: usize) -> Recording {
        let frames = (0..600).step_by(every).map(|index| {
            let t = usize_f64(index) / 60.0;
            Frame {
                wall_ms: t * 1000.0,
                took: usize_f64(every) / 60.0,
                player: [0.0, 0.0, -speed * t],
            }
        });
        Recording {
            frames: frames.collect(),
            dropped: Some(0),
        }
    }

    #[test]
    fn a_script_of_moves_is_judged_by_its_one_speed() {
        let steps: Vec<Step> = serde_json::from_str(
            r#"[{"ms":1000},{"move_to":{"x":0,"z":24,"ms":4000}},{"move_to":{"x":0,"z":0,"ms":4000}}]"#,
        )
        .unwrap();
        let judge = |recording| single_speed(&steps, &recording, 0.0, 10_000.0);
        assert_eq!(judge(walk(6.0, 1)), None);
        assert!(judge(walk(4.0, 1)).unwrap().contains("4.00 m/s"));
        assert!(judge(walk(6.0, 4)).unwrap().contains("frames"));
        let keys: Vec<Step> = serde_json::from_str(r#"[{"keys":["KeyW"],"ms":1}]"#).unwrap();
        assert_eq!(single_speed(&keys, &walk(0.0, 1), 0.0, 1.0), None);
    }

    #[test]
    fn a_case_lasts_from_its_mark_to_its_end() {
        let marks = [("k=n3", 5.0), ("n3:jog", 6.0), ("k=n3:done", 9.0)].map(|(name, w)| Mark {
            name: name.to_owned(),
            w,
        });
        assert_eq!(window(&marks, "n3"), Some((5.0, 9.0)));
        assert_eq!(window(&marks, "clean"), None);
    }
}
