//! One load: both clients started, placed, recorded through every case, and judged.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Value, json};

use super::plan::{DONE, Load};
use super::play::{Keys, Player, longest};
use super::recording::{Frame, Recorder, Recording};
use super::web::{Destination, Web, default_driver, driver_command};
use super::{ArmOn, Build, Console, Mark, Played, Rig, gates, position, query, transport_name};
use crate::cases::{Case, Hold, Step, Tier};
use crate::casts::{f32_from_i32, u64_f64, usize_f64};
use crate::engine::{Ctx, Transport};
use crate::explorer::{Explorer, ExplorerOptions};
use crate::fault::{
    Counters, Direction, Fate, Fault, FaultLink, LinkProfile, Seen, WireBandwidth, WireSnapshot,
};
use crate::machine;
use crate::stack::ExplorerTarget;

const PARCEL_M: f64 = 16.0;
/// How far the observer stands when the case does not say.
const NEAR_M: f64 = 17.0;
const MID_M: f64 = 45.0;
/// Past the server's middle tier, and still inside its area of interest.
const FAR_M: f64 = 160.0;
/// How far to the side of the sender's track the observer stands.
const ASIDE_M: f64 = 12.0;
const SETTLE: Duration = Duration::from_secs(5);
const DRAIN_EVERY: Duration = Duration::from_secs(2);
/// A hold is short and its effect depends on where in a stride it falls: it is played this often.
const HOLD_TIMES: u32 = 3;
/// A client may take a stop this long for a lost connection.
const RECONNECT_MS: f64 = 1000.0;
const COMMAND: Duration = Duration::from_secs(15);
const MOVE: Duration = Duration::from_secs(60);
/// The longest a client may take to start and arrive.
const STARTS: Duration = Duration::from_secs(15 * 60);
/// The longest a case may take besides its script: the observer's way to its place, both clients'
/// new connections, slow answers.
const AROUND_CASE: Duration = Duration::from_secs(5 * 60);
/// The longest it may take to bring down what the clients have recorded.
const DRAINS: Duration = Duration::from_secs(120);
/// A sender this far from the observer is past the server's area of interest, metres.
const INTEREST_M: f64 = 200.0;
/// What a client is asked to draw, frames a second.
const FULL_RATE: f64 = 60.0;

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
#[derive(Debug, Clone, Copy, Default, Serialize)]
struct Pair<T> {
    a: T,
    b: T,
}

#[derive(Serialize)]
struct Traffic {
    a: WireBandwidth,
    b: WireBandwidth,
    total_kbit_s: f64,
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
    /// When the sender drew at the case's `sender_fps`, wall clock.
    slowed: Option<(f64, f64)>,
    /// Between the two players as the script started.
    distance_m: f64,
    keys: Keys,
    /// Five seconds at rest on the steady path, before the script and its faults.
    idle_wire: Traffic,
    /// Frame intervals in the inserted rest must not raise the measured script frame rate.
    idle_span: (f64, f64),
    wire: Traffic,
    /// Client flows each link saw begin from the connection made for this case to its end.
    flows: Pair<u64>,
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
    /// Client flows each link had seen as both clients were ready; those of a headless client
    /// belong to its one case.
    start_flows: Option<Pair<u64>>,
    drawn: Vec<gates::Client>,
    warnings: Vec<String>,
    /// Why the load does not count.
    refusals: Vec<String>,
    /// The wall clock as each link's clock started, read as the recorders started: the
    /// journals' and the recordings' zero.
    #[serde(skip)]
    recorded_from: Option<Pair<f64>>,
}

fn wall_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |wall| wall.as_secs_f64() * 1000.0)
}

/// One line of a link's journal: a packet that reached the link, noted before its fault acted.
#[derive(Serialize)]
struct Journaled {
    /// `up` from the client towards the server, `down` back.
    direction: &'static str,
    /// When it arrived, milliseconds since the Unix epoch.
    wall_ms: f64,
    bytes: usize,
    fate: Fate,
}

/// How far the wall clock may move against a link's clock during a load that counts.
const CLOCK_MOVED_MS: f64 = 50.0;

/// The wall clock, in milliseconds, as `link`'s clock started.
fn link_zero(link: &FaultLink) -> f64 {
    wall_ms() - link.clock().as_secs_f64() * 1000.0
}

/// Why a load does not count when the wall clock moved against `name`'s clock between `started`
/// and `ended`, both [`link_zero`]: the recording and the journal keep the clock of their start,
/// the marks the clock of the moment.
fn clock_moved(name: &str, started: f64, ended: f64) -> Option<String> {
    let moved = ended - started;
    (moved.abs() > CLOCK_MOVED_MS).then(|| {
        format!(
            "the wall clock moved {moved:.0} ms against the {name}'s link during the load: its \
             recording and journal no longer line up with the marks"
        )
    })
}

/// Writes every packet that reached `link` to `to`, one JSON object a line in arrival order, its
/// time on the wall clock that started with the link at `zero`.
fn journal(link: &FaultLink, zero: f64, to: &Path) -> Result<()> {
    let tagged = |direction, name| {
        link.history(direction)
            .into_iter()
            .map(move |seen: Seen| (name, seen))
    };
    let mut packets: Vec<(&'static str, Seen)> = tagged(Direction::Uplink, "up")
        .chain(tagged(Direction::Downlink, "down"))
        .collect();
    packets.sort_by_key(|(_, seen)| seen.at);
    let mut text = Vec::new();
    for (direction, seen) in packets {
        let at = zero + seen.at.as_secs_f64() * 1000.0;
        let line = Journaled {
            direction,
            wall_ms: (at * 1000.0).round() / 1000.0,
            bytes: seen.bytes,
            fate: seen.fate,
        };
        serde_json::to_writer(&mut text, &line)?;
        text.push(b'\n');
    }
    std::fs::write(to, text).with_context(|| format!("writing {}", to.display()))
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
            seed: load.seed,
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
        if !machine.refusals().is_empty() {
            // what made the machine busy may pass
            save()?;
            tokio::time::sleep(Duration::from_secs(20)).await;
        } else if let Err(error) = self.record(load, directory, &meta).await {
            meta.lock().refusals.push(format!("{error:#}"));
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
            u64::from(load.seed),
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
        if !self.reconnects() {
            // the only connection these clients make must not know a faster path than the case's
            let first = self.played(load).next().context("no case")?;
            set_steady(&links, &first.case);
        }
        // one after the other: two engines compiling at once take longer than in turn
        let a = self
            .start(&ctx, load, sender, &links.a, "sender", 0)
            .await?;
        let b = match self
            .start(&ctx, load, observer, &links.b, "observer", 1)
            .await
        {
            Ok(b) => b,
            Err(error) => {
                let _ = a.close().await;
                return Err(error);
            }
        };
        let clients = Pair { a, b };
        let played = self.play(load, directory, meta, &links, &clients).await;
        let now = Pair {
            a: link_zero(&links.a),
            b: link_zero(&links.b),
        };
        // a load that ended before its recorders started has its journals only
        let from = meta.lock().recorded_from.unwrap_or(now);
        for (link, from, now, who, name) in [
            (&links.a, from.a, now.a, "sender", "journal-a.jsonl"),
            (&links.b, from.b, now.b, "observer", "journal-b.jsonl"),
        ] {
            let mut meta = meta.lock();
            meta.refusals.extend(clock_moved(who, from, now));
            if let Err(error) = journal(link, from, &directory.join(name)) {
                meta.refusals.push(format!("{error:#}"));
            }
        }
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

    /// Whether a client can be told to connect to Pulse again: a headless one has no command for
    /// it, and plays one case a load instead ([`super::plan::loads`]).
    fn reconnects(&self) -> bool {
        self.options.transport == Transport::WebTransport
    }

    fn played<'a>(&'a self, load: &'a Load) -> impl Iterator<Item = &'a Played> {
        load.cases
            .iter()
            .filter_map(|label| self.played.iter().find(|one| one.label == *label))
    }

    async fn start(
        &self,
        ctx: &Ctx,
        load: &Load,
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
                let entered = within(STARTS, "the start", async {
                    web.enter_as_guest().await?;
                    web.go(&Destination {
                        realm: self.realm.clone(),
                        parcel: self.parcel,
                    })
                    .await
                });
                if let Err(error) = entered.await {
                    let _ = web.close().await;
                    return Err(error);
                }
                Client::Web(web)
            }
            None => {
                let started = self.start_headless(ctx, load, build, link, name, place);
                Client::Headless(within(STARTS, "the start", started).await?)
            }
        };
        let ready = async {
            if self.options.transport == Transport::WebTransport {
                client.run(&session_fps(FULL_RATE), COMMAND).await?;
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
        load: &Load,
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
            // wallets of their own in every load: all of them meet one server
            wallet_seed: u64::from(load.number) * 2 + u64::from(place),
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
        let played: Vec<&Played> = self.played(load).collect();
        let first = played.first().context("no case")?;
        Track::of(&first.case, self.parcel).place_sender(a).await?;
        let reconnects = self.reconnects();
        // the clients that can connect again are the web's
        let web = reconnects;
        placed.observer(b, web, first, self.parcel).await?;
        sees(b, &a_wallet).await?;
        tokio::time::sleep(SETTLE).await;
        if reconnects {
            meta.lock().start_flows = Some(flows(links));
        }

        meta.lock().recorded_from = Some(Pair {
            a: link_zero(&links.a),
            b: link_zero(&links.b),
        });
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
                let times = times(one, reconnects);
                for time in 0..times {
                    let label = if times > 1 {
                        format!("{}#{time}", one.label)
                    } else {
                        one.label.clone()
                    };
                    placed.observer(b, web, one, self.parcel).await?;
                    let sender = reconnects.then_some(a_wallet.as_str());
                    let record = play_case(one, &label, self.parcel, links, clients, sender, &mark)
                        .await
                        .with_context(|| label.clone())?;
                    meta.lock().cases.push(record);
                }
            }
            mark(DONE);
            anyhow::Ok(())
        };
        let limit: Duration = played
            .iter()
            .map(|one| {
                (longest(&one.steps, one.tap) + one.after + AROUND_CASE) * times(one, reconnects)
            })
            .sum();
        let ended = while_draining(within(limit, "the cases", cases), async || {
            let drained = async {
                let (a, b) = tokio::join!(recorders.a.drain(a), recorders.b.drain(b));
                a.and(b)
            };
            within(DRAINS, "a drain", drained).await
        })
        .await;
        // what was recorded up to a failure is kept too
        let (a_recording, b_recording) = tokio::join!(
            within(DRAINS, "the last drain", recorders.a.stop(a)),
            within(DRAINS, "the last drain", recorders.b.stop(b)),
        );
        ended?;
        let recordings = Pair {
            a: a_recording.context("the sender's recording")?,
            b: b_recording.context("the observer's recording")?,
        };
        self.judge(&mut meta.lock(), &played, &recordings);
        Ok(())
    }

    /// Notes what the recordings and links say of the load, and why it does not count.
    fn judge(&self, meta: &mut Meta, played: &[&Played], recordings: &Pair<Recording>) {
        let idle: Vec<_> = meta.cases.iter().map(|one| one.idle_span).collect();
        let slowed: Vec<(f64, f64)> = meta.cases.iter().filter_map(|one| one.slowed).collect();
        let wire = |of: fn(&Traffic) -> WireBandwidth| {
            let cases = meta.cases.iter();
            cases
                .flat_map(|record| {
                    [
                        (format!("{} idle", record.label), of(&record.idle_wire)),
                        (record.label.clone(), of(&record.wire)),
                    ]
                })
                .collect::<Vec<_>>()
        };
        let flows = |of: fn(&Pair<u64>) -> u64, direction: Direction| {
            let start = meta.start_flows.iter().map(|seen| gates::Flows {
                during: "the start".to_owned(),
                seen: of(seen),
                may_reconnect: false,
            });
            let cases = meta.cases.iter().map(|record| gates::Flows {
                during: record.label.clone(),
                seen: of(&record.flows),
                may_reconnect: played
                    .iter()
                    .find(|one| one.case.name == record.case && one.script == record.script)
                    .is_some_and(|one| {
                        let profile = match direction {
                            Direction::Uplink => &one.case.up,
                            _ => &one.case.down,
                        };
                        stops(profile, one.case.hold, direction)
                    }),
            });
            start.chain(cases).collect::<Vec<_>>()
        };
        let drawn = vec![
            gates::Client {
                name: "sender",
                frames: recordings.a.frames.len() as u64,
                recorded: recordings.a.recorded,
                fps: measured_fps(&recordings.a, &idle, &slowed),
                slowed: !slowed.is_empty(),
                dropped: recordings.a.dropped,
                flows: flows(|pair| pair.a, Direction::Uplink),
                wire: wire(|pair| pair.a),
            },
            gates::Client {
                name: "observer",
                frames: recordings.b.frames.len() as u64,
                recorded: recordings.b.recorded,
                fps: measured_fps(&recordings.b, &idle, &[]),
                slowed: false,
                dropped: recordings.b.dropped,
                flows: flows(|pair| pair.b, Direction::Downlink),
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
            let (unseen, followed) = if goes_out_of_sight(&one.steps) {
                (None, None)
            } else {
                (
                    gates::drawn(recordings.b.unseen(from, to), longest_stop(&one.case)),
                    follows(recordings, from, to, &one.case),
                )
            };
            let rate = sender_rate(&one.case);
            refusals.extend(
                [
                    single_speed(&one.steps, rate, &recordings.a, from, to),
                    gates::keys_moved(&record.keys.held, |held| {
                        recordings.a.travelled(held.from, held.to)
                    }),
                    gates::session("sender", &record.pulse.a),
                    gates::session("observer", &record.pulse.b),
                    unseen,
                    followed,
                ]
                .into_iter()
                .flatten()
                .map(|why| format!("{}: {why}", record.label)),
            );
        }
        meta.drawn = drawn;
        meta.refusals.extend(refusals);
    }
}

/// Why the way the observer drew the sender from `from` to `to` refuses `case`
/// ([`gates::followed`]). Its two hops and its longest stop make even a perfect observer late. The
/// hops' delay tails and queues do not count: with the longest tails, a player that stood for a whole
/// four-second leg would pass in a case without a stop.
fn follows(recordings: &Pair<Recording>, from: f64, to: f64, case: &Case) -> Option<String> {
    gates::followed(
        from,
        to,
        case.up.delay_ms + case.down.delay_ms + longest_stop(case),
        |from, to| recordings.a.travelled(from, to),
        |from, to| recordings.b.followed(from, to),
    )
}

/// How often `one` is played in a load: each time needs a connection of its own.
fn times(one: &Played, reconnects: bool) -> u32 {
    if one.case.hold.is_some() && reconnects {
        HOLD_TIMES
    } else {
        1
    }
}

/// `work`, or an error once it has taken `limit`.
async fn within<T>(
    limit: Duration,
    what: &str,
    work: impl Future<Output = Result<T>>,
) -> Result<T> {
    let done = tokio::time::timeout(limit, work).await;
    done.unwrap_or_else(|_| Err(anyhow!("{what} took over {} s", limit.as_secs())))
}

/// Does `work` and calls `drain` every [`DRAIN_EVERY`] beside it, until the work ends or a drain
/// fails. A client forgets the lines it answers a drain with, so one under way as the work ends is
/// waited for.
async fn while_draining(
    work: impl Future<Output = Result<()>>,
    drain: impl AsyncFn() -> Result<()>,
) -> Result<()> {
    let mut work = std::pin::pin!(work);
    loop {
        tokio::select! {
            ended = &mut work => return ended,
            () = tokio::time::sleep(DRAIN_EVERY) => {}
        }
        let mut draining = std::pin::pin!(drain());
        tokio::select! {
            drained = &mut draining => drained?,
            ended = &mut work => return ended.and(draining.await),
        }
    }
}

fn measured_fps(recording: &Recording, idle: &[(f64, f64)], slowed: &[(f64, f64)]) -> Option<f64> {
    recording.fps(|frame| in_none(frame, idle) && in_none(frame, slowed))
}

/// Whether no part of `frame` was drawn in one of `spans`.
fn in_none(frame: &Frame, spans: &[(f64, f64)]) -> bool {
    let began = frame.wall_ms - frame.took * 1000.0;
    !spans
        .iter()
        .any(|(from, to)| *from <= frame.wall_ms && began <= *to)
}

/// The rate the sender draws `case` at, frames a second.
fn sender_rate(case: &Case) -> f64 {
    case.sender_fps
        .map_or(FULL_RATE, |[from, to]| ((from + to) / 2.0).round())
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

/// The longest `case` stops either hop at a time, milliseconds.
fn longest_stop(case: &Case) -> f64 {
    let stalls = [case.up.stall, case.down.stall].into_iter().flatten();
    stalls
        .map(|stall| stall.ms)
        .chain(case.hold.map(|hold| hold.ms))
        .fold(0.0, f64::max)
}

/// Whether a script takes the sender where the server no longer tells the observer of it.
fn goes_out_of_sight(steps: &[Step]) -> bool {
    steps.iter().any(|step| {
        step.until_farther_m.is_some_and(|far| far >= INTEREST_M) || goes_out_of_sight(&step.during)
    })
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
/// too few frames of it for `rate` frames a second. A script with keys, or with moves of several
/// speeds, is not judged here ([`gates::keys_moved`] judges the keys).
fn single_speed(
    steps: &[Step],
    rate: f64,
    sender: &Recording,
    from: f64,
    to: f64,
) -> Option<String> {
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
    if usize_f64(frames) < lasts * rate / 2.0 {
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

    async fn place_sender(&self, client: &impl Console) -> Result<()> {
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
    at: Option<(Tier, [f64; 3], [f64; 3])>,
}

impl Placed {
    async fn observer(
        &mut self,
        client: &impl Console,
        web: bool,
        played: &Played,
        parcel: (i32, i32),
    ) -> Result<()> {
        let tier = played.case.tier;
        let distance = played.case.distance_m.unwrap_or(match tier {
            Tier::Near => NEAR_M,
            Tier::Mid => MID_M,
            Tier::Far => FAR_M,
        });
        let track = Track::of(&played.case, parcel);
        let (stands, faces) = match played.case.observer {
            Some(own) => (own.at, own.look_at),
            None => track.beside(distance),
        };
        let at = (tier, stands, faces);
        if self.at == Some(at) {
            return Ok(());
        }
        let far = tier == Tier::Far;
        if web && (far || self.at.is_some_and(|(tier, ..)| tier == Tier::Far)) {
            // far off, the scene there must load before a player can stand in it
            let (x, y) = if far {
                let index = |metres: f64| (metres / PARCEL_M).floor();
                (index(stands[0]), index(stands[2]))
            } else {
                (f64::from(parcel.0), f64::from(parcel.1))
            };
            let teleport = format!("/teleport {x} {y} --wait --timeout-seconds 90");
            client.run(&teleport, Duration::from_secs(100)).await?;
        }
        client.run(&place(stands, faces), MOVE).await?;
        self.at = Some(at);
        tokio::time::sleep(Duration::from_secs(2)).await;
        if far {
            let [x, _, z] = position(client).await?;
            let off = (x - stands[0]).hypot(z - stands[2]);
            ensure!(off < 2.0, "the observer stands {off:.1} m from its place");
        }
        Ok(())
    }
}

/// Puts the delay and jitter of `case` on its two hops, without what it times or draws besides.
fn set_steady(links: &Pair<FaultLink>, case: &Case) {
    let (up, down) = (steady(&case.up), steady(&case.down));
    links.a.set(Direction::Uplink, Fault::Path(up));
    links.b.set(Direction::Downlink, Fault::Path(down));
}

fn flows(links: &Pair<FaultLink>) -> Pair<u64> {
    Pair {
        a: links.a.counters().flows,
        b: links.b.counters().flows,
    }
}

/// Ends both clients' Pulse sessions and begins new ones on the steady path of `case`.
///
/// The server keeps the fastest path a session has had and stamps the sender's states by it, and
/// the observer keeps the delay it measured for a player it draws. In one session, a case would
/// be played on what the case before it left there. The observer draws the sender for as long as
/// they share a LiveKit room too, so it leaves its rooms until it has let go of the sender.
async fn connect_afresh(
    links: &Pair<FaultLink>,
    clients: &Pair<impl Console>,
    case: &Case,
    sender: &str,
) -> Result<()> {
    let Pair { a, b } = clients;
    let both = async |line: &str| tokio::try_join!(a.run(line, COMMAND), b.run(line, COMMAND));
    let rooms = connected_rooms(b).await?;
    both("/pulse_connection disconnect").await?;
    for room in &rooms {
        b.run(&format!("/room_connection {room} disconnect"), COMMAND)
            .await?;
    }
    lost(b, sender).await?;
    for room in &rooms {
        b.run(&format!("/room_connection {room} connect"), COMMAND)
            .await?;
    }
    // between the sessions: neither may begin on another path
    set_steady(links, case);
    both("/pulse_connection connect").await?;
    tokio::try_join!(authenticated(a), authenticated(b))?;
    // joining a room is work the case's recording should not have
    wait("the observer's rooms", async || {
        let joined = connected_rooms(b).await?;
        ensure!(
            rooms.iter().all(|room| joined.contains(room)),
            "it is in {joined:?} of {rooms:?}"
        );
        Ok(())
    })
    .await?;
    sees(b, sender).await
}

/// The LiveKit rooms the client is in, as `/room_connection` names them.
async fn connected_rooms(client: &impl Console) -> Result<Vec<&'static str>> {
    let mut rooms = Vec::new();
    for room in ["island", "scene"] {
        let state = query(client, &format!("/room_diagnostics {room}")).await?;
        if state["room"]["state"] == "connected" {
            rooms.push(room);
        }
    }
    Ok(rooms)
}

/// Plays one case on the networks it names, and puts the clean ones back. With the wallet of the
/// `sender` both clients connect to Pulse again for it; without, their session must be new and
/// begun on the case's steady path.
async fn play_case(
    one: &Played,
    label: &str,
    parcel: (i32, i32),
    links: &Pair<FaultLink>,
    clients: &Pair<impl Console>,
    sender: Option<&str>,
    mark: &(dyn Fn(&str) + Sync),
) -> Result<CaseRecord> {
    let Pair { a, b } = clients;
    let case = &one.case;
    let slowed_from = wall_ms();
    if case.sender_fps.is_some() {
        a.run(&session_fps(sender_rate(case)), COMMAND).await?;
    }
    let track = Track::of(case, parcel);
    track.place_sender(a).await?;
    let flows_before = match sender {
        Some(sender) => {
            let before = flows(links);
            connect_afresh(links, clients, case, sender).await?;
            before
        }
        None => Pair::default(),
    };
    // the observer's playback adapts to the path's delay before the script starts; what the case
    // times or draws from there on starts with it
    tokio::time::sleep(Duration::from_secs(3)).await;
    // Leave the script marks and the start of timed faults at the first input.
    check_sessions(clients).await?;
    let before_idle = flows(links);
    let resting = wall_ms();
    let idle_start = snapshots(links)?;
    tokio::time::sleep(Duration::from_secs(5)).await;
    let idle_wire = snapshots(links)?.bandwidth_since(idle_start)?;
    let idle_span = (resting, wall_ms());
    check_idle_flows(before_idle, flows(links))?;
    check_sessions(clients).await?;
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
        tap: one.tap,
        mark: &step_mark,
        wall: &wall_ms,
        hold: &hold,
    };
    let keys = player.play(&one.steps).await?;
    tokio::time::sleep(one.after).await;
    mark(&format!("k={label}:done"));
    let after = snapshots(links)?;
    let flows_after = flows(links);
    links.a.set(Direction::Uplink, Fault::Pass);
    links.b.set(Direction::Downlink, Fault::Pass);
    let mut slowed = None;
    if case.sender_fps.is_some() {
        a.run(&session_fps(FULL_RATE), COMMAND).await?;
        slowed = Some((slowed_from, wall_ms()));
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
        slowed,
        distance_m: (start[0] - observer[0]).hypot(start[2] - observer[2]),
        keys,
        idle_wire,
        idle_span,
        wire: after.bandwidth_since(before)?,
        flows: Pair {
            a: flows_after.a - flows_before.a,
            b: flows_after.b - flows_before.b,
        },
        pulse: Pair {
            a: pulse_a,
            b: pulse_b,
        },
    })
}

fn session_fps(fps: f64) -> String {
    format!("/session_graphics fps {fps}")
}

// A long scripted hold can allow a reconnect, but the idle path never has a hold.
fn check_idle_flows(before: Pair<u64>, after: Pair<u64>) -> Result<()> {
    ensure!(
        before.a == after.a && before.b == after.b,
        "idle: client flows changed from {before:?} to {after:?}"
    );
    Ok(())
}

async fn check_sessions(clients: &Pair<impl Console>) -> Result<()> {
    let (a, b) = tokio::try_join!(
        query(&clients.a, "/pulse_state"),
        query(&clients.b, "/pulse_state")
    )?;
    for (name, state) in [("sender", a), ("observer", b)] {
        if let Some(reason) = gates::session(name, &state) {
            bail!("idle: {reason}");
        }
    }
    Ok(())
}

impl Pair<WireSnapshot> {
    fn bandwidth_since(self, before: Self) -> Result<Traffic> {
        let a = self.a.bandwidth_since(before.a)?;
        let b = self.b.bandwidth_since(before.b)?;
        Ok(Traffic {
            a,
            b,
            total_kbit_s: a.uplink.kbit_s + a.downlink.kbit_s + b.uplink.kbit_s + b.downlink.kbit_s,
        })
    }
}

fn snapshots(links: &Pair<FaultLink>) -> Result<Pair<WireSnapshot>> {
    Ok(Pair {
        a: links.a.wire_snapshot()?,
        b: links.b.wire_snapshot()?,
    })
}

/// Waits until the client's Pulse session is up.
async fn authenticated(client: &impl Console) -> Result<()> {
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
async fn sees(observer: &impl Console, wallet: &str) -> Result<()> {
    wait("the observer to see the sender", async || {
        let seen = foreign_movement(observer, wallet).await?;
        ensure!(
            names(&seen, wallet) && seen["position"].is_array(),
            "it reports {seen}"
        );
        Ok(())
    })
    .await
}

/// Waits until the observer has let go of the player of `wallet`, with all it measured of it.
async fn lost(observer: &impl Console, wallet: &str) -> Result<()> {
    wait("the observer to let go of the sender", async || {
        let seen = foreign_movement(observer, wallet).await?;
        ensure!(!names(&seen, wallet), "it reports {seen}");
        Ok(())
    })
    .await
}

async fn foreign_movement(observer: &impl Console, wallet: &str) -> Result<Value> {
    observer
        .run(&format!("/movement_profile {wallet}"), COMMAND)
        .await?;
    query(observer, "/foreign_movement").await
}

fn names(seen: &Value, wallet: &str) -> bool {
    seen["wallet"]
        .as_str()
        .is_some_and(|seen| seen.eq_ignore_ascii_case(wallet))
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

    /// A client that goes where it is told, or stays short of it, and keeps what it was told.
    #[derive(Default)]
    struct Walker {
        lines: Mutex<Vec<String>>,
        at: Mutex<[f64; 3]>,
        short_by: f64,
    }

    impl Console for Walker {
        async fn run(&self, line: &str, _deadline: Duration) -> Result<String> {
            if line == "/world_state" {
                return Ok(json!({ "position": *self.at.lock() }).to_string());
            }
            if let Some(to) = line.strip_prefix("/move_player_to ") {
                let to: Vec<f64> = to.split(' ').map_while(|word| word.parse().ok()).collect();
                *self.at.lock() = [to[0], to[1], to[2] - self.short_by];
            }
            self.lines.lock().push(line.to_owned());
            Ok(String::new())
        }
    }

    fn standing(tier: &str, distance: f64) -> Played {
        let case = format!(
            r#"{{"name":"x","about":"","layers":[],"up":{{}},"down":{{}},"tier":"{tier}",
                "distance_m":{distance},"script":"x"}}"#
        );
        Played {
            label: tier.to_owned(),
            case: serde_json::from_str(&case).unwrap(),
            script: "x".to_owned(),
            steps: Vec::new(),
            after: Duration::ZERO,
            tap: Duration::ZERO,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_far_observer_of_the_web_stands_as_far_as_the_case_says() {
        let client = Walker::default();
        let mut placed = Placed::default();
        let away = || {
            let [x, _, z] = *client.at.lock();
            (x - 360.0).hypot(z - 680.0)
        };
        for (tier, distance) in [("far", 158.0), ("far", 120.0), ("near", 17.0)] {
            let one = standing(tier, distance);
            placed
                .observer(&client, true, &one, (20, 40))
                .await
                .unwrap();
            assert!((away() - distance).abs() < 1e-6, "{tier}: {} m", away());
        }
        let lines = client.lines.lock().clone();
        let teleports = lines.iter().filter(|line| line.starts_with("/teleport"));
        let to: Vec<_> = teleports.map(|line| &line[10..15]).collect();
        // the parcel it will stand in, and back to where the clients meet
        assert_eq!(to, ["23 52", "23 49", "20 40"]);
        assert_eq!(lines.len(), 6, "a move after each: {lines:?}");
    }

    #[tokio::test(start_paused = true)]
    async fn an_observer_stands_where_its_case_puts_it() {
        let client = Walker::default();
        let mut one = standing("near", 27.8);
        let own = r#"{"at":[457,4.7,668.5],"look_at":[463,1,648]}"#;
        one.case.observer = Some(serde_json::from_str(own).unwrap());
        Placed::default()
            .observer(&client, true, &one, (20, 40))
            .await
            .unwrap();
        let line = "/move_player_to 457 4.7 668.5 --camera-target 463 1 648 --wait";
        assert_eq!(*client.lines.lock(), [line]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_far_observer_that_does_not_reach_its_place_is_an_error() {
        let client = Walker {
            short_by: 34.0,
            ..Walker::default()
        };
        let far = standing("far", 158.0);
        let placed = Placed::default()
            .observer(&client, true, &far, (20, 40))
            .await;
        let error = placed.unwrap_err().to_string();
        assert!(error.contains("34.0 m from its place"), "{error}");
    }

    const SENDER: &str = "0xaa";

    /// A client that opens a flow through its link each time it connects to Pulse, and draws the
    /// sender while it is connected or in the scene's room.
    struct Fake {
        link: std::net::SocketAddr,
        /// One for each connection, the last one open while `connected`.
        sockets: Mutex<Vec<std::net::UdpSocket>>,
        connected: std::sync::atomic::AtomicBool,
        in_room: std::sync::atomic::AtomicBool,
        /// How often it was asked for the sender and had let go of it.
        let_go: std::sync::atomic::AtomicUsize,
    }

    impl Fake {
        fn new(link: &FaultLink) -> Self {
            let fake = Self {
                link: link.address(),
                sockets: Mutex::default(),
                connected: false.into(),
                in_room: true.into(),
                let_go: 0.into(),
            };
            fake.connect(true);
            fake
        }

        fn connect(&self, connected: bool) {
            if connected {
                let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
                socket.send_to(b"hello", self.link).unwrap();
                self.sockets.lock().push(socket);
            }
            self.connected
                .store(connected, std::sync::atomic::Ordering::SeqCst);
        }

        fn connections(&self) -> usize {
            self.sockets.lock().len()
        }
    }

    impl Console for Fake {
        async fn run(&self, line: &str, _deadline: Duration) -> Result<String> {
            let order = std::sync::atomic::Ordering::SeqCst;
            let connected = self.connected.load(order);
            let in_room = self.in_room.load(order);
            Ok(match line {
                "/pulse_connection disconnect" => {
                    self.connect(false);
                    String::new()
                }
                "/pulse_connection connect" => {
                    self.connect(true);
                    String::new()
                }
                "/pulse_state" if connected => r#"{"state":"authenticated"}"#.to_owned(),
                "/pulse_state" => r#"{"state":"paused"}"#.to_owned(),
                "/room_connection scene disconnect" => {
                    self.in_room.store(false, order);
                    String::new()
                }
                "/room_connection scene connect" => {
                    self.in_room.store(true, order);
                    String::new()
                }
                "/room_diagnostics scene" if in_room => {
                    r#"{"room":{"state":"connected"}}"#.to_owned()
                }
                line if line.starts_with("/room_diagnostics") => r#"{"room":null}"#.to_owned(),
                "/foreign_movement" if connected || in_room => {
                    json!({ "wallet": SENDER, "position": [0, 0, 0] }).to_string()
                }
                "/foreign_movement" => {
                    self.let_go.fetch_add(1, order);
                    r#"{"count":0}"#.to_owned()
                }
                "/world_state" => r#"{"position":[360,0,680]}"#.to_owned(),
                _ => String::new(),
            })
        }
    }

    /// What the server and the observer keep of a path lasts as long as a session.
    #[tokio::test]
    async fn every_case_begins_on_new_connections_made_on_its_own_path() {
        let upstream = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let ctx = Ctx::new(
            Arc::new(crate::stack::Stack::pulse_only(
                upstream.local_addr().unwrap(),
            )),
            "unit",
            "fresh-case",
            0,
            1,
            std::env::temp_dir().join("comms-e2e-unit"),
        );
        let link = async |name| {
            let listen = "127.0.0.1:0".parse().unwrap();
            FaultLink::udp(&ctx, name, listen, upstream.local_addr().unwrap())
                .await
                .unwrap()
        };
        let links = Pair {
            a: link("sender").await,
            b: link("observer").await,
        };
        let before_connect = snapshots(&links).unwrap();
        let clients = Pair {
            a: Fake::new(&links.a),
            b: Fake::new(&links.b),
        };
        wait("the first flows", async || {
            let seen = flows(&links);
            ensure!((seen.a, seen.b) == (1, 1), "{seen:?}");
            Ok(())
        })
        .await
        .unwrap();
        clients
            .b
            .connected
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let refusal = check_sessions(&clients).await.unwrap_err();
        assert!(refusal.to_string().contains("observer"));
        clients
            .b
            .connected
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let setup = snapshots(&links)
            .unwrap()
            .bandwidth_since(before_connect)
            .unwrap();
        assert_eq!(setup.a.uplink.udp_payload_bytes, 5);
        assert_eq!(setup.b.uplink.udp_payload_bytes, 5);
        let expected = setup.a.uplink.kbit_s + setup.b.uplink.kbit_s;
        assert!((setup.total_kbit_s - expected).abs() < 1e-9);
        let delayed = links.a.counters().delayed;

        let connections = Mutex::new(Vec::new());
        let mark = |name: &str| {
            if !name.contains("done") {
                let made = (clients.a.connections(), clients.b.connections());
                connections.lock().push((name.to_owned(), made));
            }
        };
        for (name, delay) in [("fast", 1), ("slow", 60)] {
            let case = serde_json::from_str(&format!(
                r#"{{"name":"{name}","about":"","layers":[],"up":{{"delay_ms":{delay}}},"down":{{}},
                    "tier":"near","script":"x"}}"#
            ))
            .unwrap();
            let played = Played {
                label: name.to_owned(),
                case,
                script: "x".to_owned(),
                steps: serde_json::from_str(r#"[{"ms":1}]"#).unwrap(),
                after: Duration::ZERO,
                tap: Duration::ZERO,
            };
            let start_flows = flows(&links);
            let record = play_case(
                &played,
                name,
                (20, 40),
                &links,
                &clients,
                Some(SENDER),
                &mark,
            )
            .await
            .unwrap();
            assert_eq!((record.flows.a, record.flows.b), (1, 1), "{name}");
            assert!(record.idle_span.1 > record.idle_span.0);
            // Both clients authenticated again. A rest spanning that handshake must fail.
            assert!(check_idle_flows(start_flows, flows(&links)).is_err());
            for idle in [record.idle_wire.a, record.idle_wire.b] {
                assert!(idle.duration_seconds >= 5.0);
                assert_eq!(idle.uplink.packets, 0, "the handshake preceded idle");
            }
            assert!(record.wire.a.duration_seconds < record.idle_wire.a.duration_seconds);
        }
        assert_eq!(
            *connections.lock(),
            [("k=fast".to_owned(), (2, 2)), ("k=slow".to_owned(), (3, 3))]
        );
        let order = std::sync::atomic::Ordering::SeqCst;
        assert_eq!(clients.b.let_go.load(order), 2, "once before each case");
        assert!(clients.b.in_room.load(order), "back in its room");
        // a connection begun before its case's path was in force would have passed at once
        assert_eq!(links.a.counters().delayed - delayed, 2);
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

    fn case(more: &str) -> Case {
        serde_json::from_str(&format!(
            r#"{{"name":"x","about":"","layers":[],"up":{{}},"tier":"near","script":"x",{more}}}"#
        ))
        .unwrap()
    }

    fn quiet() -> Case {
        case(r#""down":{}"#)
    }

    #[test]
    fn only_a_stop_or_a_way_out_of_sight_excuses_an_observer_that_loses_the_sender() {
        assert_eq!(longest_stop(&quiet()), 0.0);
        let stall = case(r#""down":{"stall":{"ms":1500,"every_ms":15000}}"#);
        assert_eq!(longest_stop(&stall), 1500.0);
        let hold = case(r#""down":{},"hold":{"hop":"up","ms":3000}"#);
        assert_eq!(longest_stop(&hold), 3000.0);

        let steps = |far: f64| -> Vec<Step> {
            serde_json::from_str(&format!(r#"[{{"during":[{{"until_farther_m":{far}}}]}}]"#))
                .unwrap()
        };
        assert!(goes_out_of_sight(&steps(225.0)));
        assert!(!goes_out_of_sight(&steps(60.0)));
    }

    fn walk(speed: f64, every: usize) -> Recording {
        let frames = (0..600).step_by(every).map(|index| {
            let t = usize_f64(index) / 60.0;
            Frame {
                wall_ms: t * 1000.0,
                took: usize_f64(every) / 60.0,
                player: [0.0, 0.0, -speed * t],
                ghost: None,
            }
        });
        Recording {
            frames: frames.collect(),
            dropped: Some(0),
            recorded: None,
        }
    }

    #[test]
    fn a_script_of_moves_is_judged_by_its_one_speed() {
        let steps: Vec<Step> = serde_json::from_str(
            r#"[{"ms":1000},{"move_to":{"x":0,"z":24,"ms":4000}},{"move_to":{"x":0,"z":0,"ms":4000}}]"#,
        )
        .unwrap();
        let judge = |recording| single_speed(&steps, FULL_RATE, &recording, 0.0, 10_000.0);
        assert_eq!(judge(walk(6.0, 1)), None);
        assert!(judge(walk(4.0, 1)).unwrap().contains("4.00 m/s"));
        assert!(judge(walk(6.0, 4)).unwrap().contains("frames"));
        // a sender slowed to 15 frames a second draws as many as it should
        let slow = single_speed(&steps, 15.0, &walk(6.0, 4), 0.0, 10_000.0);
        assert_eq!(slow, None);
        let keys: Vec<Step> = serde_json::from_str(r#"[{"keys":["KeyW"],"ms":1}]"#).unwrap();
        let still = single_speed(&keys, FULL_RATE, &walk(0.0, 1), 0.0, 1.0);
        assert_eq!(still, None);
    }

    #[test]
    fn a_sender_that_its_keys_did_not_move_is_refused() {
        let held = |code: &str, from: f64, to: f64| super::super::play::Held {
            code: code.to_owned(),
            from,
            to,
        };
        let keys = [held("KeyW", 1000.0, 5000.0), held("KeyS", 7000.0, 7520.0)];
        let judge = |sender: &Recording| {
            gates::keys_moved(&keys, |held| sender.travelled(held.from, held.to))
        };
        for speed in [0.5, 1.5, 10.0] {
            assert_eq!(judge(&walk(speed, 1)), None, "{speed} m/s");
        }
        // a sender slowed to 10 frames a second
        assert_eq!(judge(&walk(1.5, 6)), None);
        let still = judge(&walk(0.0, 1)).unwrap();
        assert!(still.contains("2 of 2") && still.contains("KeyW held for 4.0 s"));

        // the focus went between the two
        let mut stopped = walk(8.0, 1);
        let at = stopped.frames[360].player;
        for frame in &mut stopped.frames[360..] {
            frame.player = at;
        }
        let late = judge(&stopped).unwrap();
        assert!(late.contains("1 of 2") && late.contains("KeyS"), "{late}");
        // a script without keys
        assert_eq!(gates::keys_moved(&[], |_| 0.0), None);
    }

    /// Stands for a second, then goes eight four-second legs of 24 m at 6 m/s, there and back.
    fn shuttle(t: f64) -> [f64; 3] {
        let moving = (t - 1.0).clamp(0.0, 32.0);
        let into = moving.rem_euclid(4.0);
        let back = (moving / 8.0).fract() >= 0.5;
        [0.0, 0.0, if back { 24.0 - 6.0 * into } else { 6.0 * into }]
    }

    /// The sender on the shuttle, and the observer drawing it where `drawn` says at each time.
    fn shuttled(drawn: impl Fn(f64) -> [f64; 3]) -> Pair<Recording> {
        let recording = |position: &dyn Fn(f64) -> [f64; 3], ghost: bool| {
            let frames = (0..35 * 60).map(|index| {
                let t = usize_f64(index) / 60.0;
                Frame {
                    wall_ms: t * 1000.0,
                    took: 1.0 / 60.0,
                    player: if ghost { [0.0; 3] } else { position(t) },
                    ghost: ghost.then(|| position(t)),
                }
            });
            Recording {
                frames: frames.collect(),
                ..Recording::default()
            }
        };
        Pair {
            a: recording(&shuttle, false),
            b: recording(&drawn, true),
        }
    }

    #[test]
    fn a_sender_drawn_late_is_followed() {
        for lag in [0.3, 0.9] {
            let pair = shuttled(|t| shuttle(t - lag));
            assert_eq!(follows(&pair, 0.0, 34_000.0, &quiet()), None, "{lag}");
        }
    }

    /// The networks of the shared cases `n7` and `n10`, the second without its losses and with its
    /// two-second stop; for each, seconds of a lag that takes both hops to explain, and of a stand
    /// that they do not.
    fn long_paths() -> [(Case, f64, f64); 2] {
        let hop = r#"{"delay_ms":250,"jitter_ms":50,"jitter":"nr","tail":{"pct":10,"mean_ms":200,"max_ms":1000}}"#;
        let hop: LinkProfile = serde_json::from_str(hop).unwrap();
        let path = |down: &str| {
            let mut case = case(down);
            let stall = case.down.stall;
            (case.up, case.down) = (hop, LinkProfile { stall, ..hop });
            case
        };
        [
            (path(r#""down":{}"#), 1.7, 4.0),
            (
                path(r#""down":{"stall":{"ms":2000,"at_ms":2000,"every_ms":10000}}"#),
                3.7,
                5.0,
            ),
        ]
    }

    #[test]
    fn a_sender_drawn_as_late_as_a_long_path_makes_it_is_followed() {
        for (case, lag, _) in long_paths() {
            let pair = shuttled(|t| shuttle(t - lag));
            assert_eq!(follows(&pair, 0.0, 34_000.0, &case), None, "{lag}");
        }
    }

    #[test]
    fn a_drawn_player_that_stands_on_a_long_path_is_refused() {
        for (case, _, stands) in long_paths() {
            let pair = shuttled(|t| {
                shuttle(if (17.7..17.7 + stands).contains(&t) {
                    17.0
                } else {
                    t - 0.7
                })
            });
            let why = follows(&pair, 0.0, 34_000.0, &case);
            assert!(why.is_some(), "{stands}");
        }
    }

    /// Standing still changes no velocity, so the frames alone would count it as smooth.
    #[test]
    fn a_drawn_player_that_stands_is_refused() {
        let pair = shuttled(|_| shuttle(0.0));
        let why = follows(&pair, 0.0, 34_000.0, &quiet()).unwrap();
        assert!(
            why.contains("go 0.0 m while it went 6.0 m, 0.0 s into"),
            "{why}"
        );
    }

    #[test]
    fn a_drawn_player_that_stands_for_one_leg_is_refused() {
        let pair = shuttled(|t| {
            shuttle(if (17.3..21.3).contains(&t) {
                17.0
            } else {
                t - 0.3
            })
        });
        let why = follows(&pair, 0.0, 34_000.0, &quiet()).unwrap();
        assert!(why.contains("16.0 s into the case"), "{why}");
    }

    #[test]
    fn a_hold_may_stop_the_drawn_player_for_its_length() {
        let held = |t: f64| {
            shuttle(if t < 10.0 {
                t - 0.3
            } else {
                (t - 2.3).max(9.7)
            })
        };
        let pair = shuttled(held);
        let hold = case(r#""down":{},"hold":{"hop":"down","ms":2000}"#);
        assert_eq!(follows(&pair, 0.0, 34_000.0, &hold), None);
        assert!(follows(&pair, 0.0, 34_000.0, &quiet()).is_some());
    }

    #[test]
    fn a_sender_is_judged_by_the_frames_drawn_outside_its_slow_span() {
        // two seconds at the full rate, eight at 15 from the command on, two at the full rate
        let mut frames = Vec::new();
        let mut wall_ms = 0.0;
        for (count, rate) in [(120, 60.0), (120, 15.0), (120, 60.0)] {
            for _ in 0..count {
                let took = 1.0 / rate;
                wall_ms += took * 1000.0;
                frames.push(Frame {
                    wall_ms,
                    took,
                    player: [0.0; 3],
                    ghost: None,
                });
            }
        }
        let recording = Recording {
            frames,
            ..Recording::default()
        };
        // the answer that ends the span comes inside the last slow frame
        let span = [(2001.0, 9990.0)];
        let idle = [(0.0, 1999.0), (10001.0, 12000.0)];
        let fps = measured_fps(&recording, &[], &span).unwrap();
        let script = measured_fps(&recording, &idle, &[]).unwrap();
        assert!((script - 15.0).abs() < 1e-6);
        assert_eq!(measured_fps(&recording, &idle, &span), None);
        assert!((fps - 60.0).abs() < 1e-6, "{fps}");
        // the marks begin later than the slow frames do
        let marked = recording.fps(|frame| in_none(frame, &[(7000.0, 9990.0)]));
        assert!(marked.unwrap() < super::gates::FPS_MIN);
    }

    #[tokio::test(start_paused = true)]
    async fn a_drain_under_way_as_the_cases_end_is_waited_for() {
        let (asked, kept) = (Mutex::new(0), Mutex::new(0));
        let drain = async || {
            *asked.lock() += 1;
            tokio::time::sleep(Duration::from_millis(500)).await;
            *kept.lock() += 1;
            Ok(())
        };
        let cases = async {
            tokio::time::sleep(DRAIN_EVERY + Duration::from_millis(100)).await;
            Ok(())
        };
        while_draining(cases, drain).await.unwrap();
        assert_eq!((*asked.lock(), *kept.lock()), (1, 1));

        let failed = while_draining(std::future::pending(), async || Err(anyhow!("gone"))).await;
        assert_eq!(failed.unwrap_err().to_string(), "gone");
    }

    #[tokio::test(start_paused = true)]
    async fn cases_that_never_end_are_an_error_past_their_limit() {
        let limit = Duration::from_secs(9);
        let ended = within(limit, "the cases", std::future::pending::<Result<()>>()).await;
        assert_eq!(ended.unwrap_err().to_string(), "the cases took over 9 s");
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

    /// The journal keeps each packet of both directions with its wall clock, size and fate.
    #[tokio::test]
    async fn a_journal_lists_every_packet_that_crossed_the_link() {
        let upstream = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let server = upstream.local_addr().unwrap();
        let ctx = Ctx::new(
            Arc::new(crate::stack::Stack::pulse_only(server)),
            "unit",
            "journal",
            0,
            1,
            std::env::temp_dir().join("comms-e2e-unit"),
        );
        let listen = "127.0.0.1:0".parse().unwrap();
        let link = FaultLink::udp(&ctx, "sender", listen, server)
            .await
            .unwrap();
        let zero = link_zero(&link);
        let client = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let before = wall_ms();
        // up on a slow path, down at once, then up into a stall
        link.set(
            Direction::Uplink,
            Fault::Path(LinkProfile {
                delay_ms: 30.0,
                ..LinkProfile::default()
            }),
        );
        client.send_to(b"hello", link.address()).await.unwrap();
        let mut buffer = [0u8; 64];
        let (_, relay) = upstream.recv_from(&mut buffer).await.unwrap();
        upstream.send_to(b"hi!", relay).await.unwrap();
        client.recv_from(&mut buffer).await.unwrap();
        link.set(Direction::Uplink, Fault::Stall);
        client.send_to(b"bye!!!", link.address()).await.unwrap();
        wait("the stalled packet", async || {
            ensure!(link.history(Direction::Uplink).len() == 2);
            Ok(())
        })
        .await
        .unwrap();
        let after = wall_ms();

        let directory =
            std::env::temp_dir().join(format!("comms-e2e-journal-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let to = directory.join("journal-a.jsonl");
        journal(&link, zero, &to).unwrap();
        let text = std::fs::read_to_string(&to).unwrap();
        // a later zero moves every time with it
        journal(&link, zero + 1000.0, &to).unwrap();
        let shifted = std::fs::read_to_string(&to).unwrap();
        let _ = std::fs::remove_dir_all(&directory);
        let lines: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let packets: Vec<(&str, u64, &str)> = lines
            .iter()
            .map(|line| {
                (
                    line["direction"].as_str().unwrap(),
                    line["bytes"].as_u64().unwrap(),
                    line["fate"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            packets,
            [
                ("up", 5, "Delayed"),
                ("down", 3, "Passed"),
                ("up", 6, "Lost")
            ]
        );
        let at: Vec<f64> = lines
            .iter()
            .map(|line| line["wall_ms"].as_f64().unwrap())
            .collect();
        // the link's clock and the wall clock are read a little apart
        assert!(
            at[0] >= before - 5.0 && at.is_sorted() && at[2] <= after + 5.0,
            "{at:?}"
        );
        // the delay lies between the packet up and the answer down
        assert!(at[1] - at[0] >= 25.0, "{at:?}");
        let moved: Vec<f64> = shifted
            .lines()
            .zip(&at)
            .map(|(line, at)| {
                let line: Value = serde_json::from_str(line).unwrap();
                line["wall_ms"].as_f64().unwrap() - at
            })
            .collect();
        assert_eq!(moved.len(), 3);
        assert!(
            moved.iter().all(|by| (by - 1000.0).abs() < 0.01),
            "{moved:?}"
        );
    }

    /// A wall clock that moved against a link's after the recorders started fails the load.
    #[test]
    fn a_load_whose_wall_clock_moved_does_not_count() {
        assert_eq!(clock_moved("sender", 1000.0, 1049.0), None);
        assert_eq!(clock_moved("sender", 1000.0, 951.0), None);
        let refusal = clock_moved("observer", 1000.0, 940.0).unwrap();
        assert!(
            refusal.contains("moved -60 ms against the observer's link"),
            "{refusal}"
        );
        assert!(clock_moved("sender", 1000.0, 1051.0).is_some());
    }
}
