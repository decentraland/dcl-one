use super::*;
use bevy_console::ConsoleCommand;
use common::util::AsH160;
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use serde_json::json;

use crate::pulse::{peers::PeerSnapshot, transport::UplinkSnapshot};

pub(super) struct PulseDebugPlugin;

impl Plugin for PulseDebugPlugin {
    fn build(&self, app: &mut App) {
        let client = !app
            .world()
            .contains_resource::<common::structs::NoRenderApp>()
            && !common::structs::server_mode();
        let mut inputs = Vec::new();
        if client {
            app.add_console_command::<PulseConnection, _>(pulse_connection);
            inputs.push(DebugInput {
                label: "Connection",
                field: "connectionEnabled",
                command: "/pulse_connection {value}",
                kind: DebugInputKind::ActionButton {
                    enable: ("Connect", "connect"),
                    disable: ("Disconnect", "disconnect"),
                },
            });
        }
        inputs.push(DebugInput {
            label: "Look up peer by wallet",
            field: "wallet",
            command: "/pulse_lookup {value}",
            kind: DebugInputKind::Text,
        });
        app.init_resource::<PeerLookup>()
            .add_console_command::<PulseState, _>(pulse_state)
            .add_console_command::<PulseLookup, _>(pulse_lookup)
            .add_console_command::<PulsePeers, _>(pulse_peers)
            .add_debug_section(DebugSection {
                title: "Pulse",
                query: "/pulse_state",
                fields: &[
                    ("Transport state", "state"),
                    ("Authenticated", "authenticated"),
                    ("Scene animation carried by Pulse", "sceneAnimation"),
                    ("Outbound payload (B/s)", "sentBytes"),
                    ("Inbound payload (B/s)", "receivedBytes"),
                    ("Outbound packets/s", "sentPackets"),
                    ("Inbound packets/s", "receivedPackets"),
                    ("Resync requests (last 60s)", "resyncs"),
                    ("Subjects awaiting resync", "pendingResyncs"),
                    ("Peers held", "peers"),
                    ("Sequence gaps (this connection)", "connection.sequenceGaps"),
                    ("Undecodable messages", "connection.undecodable"),
                    ("Emote for selected peer", "emote"),
                    ("Uplink stalled", "uplink.stalled"),
                    (
                        "Unacknowledged reliable messages (web: queued)",
                        "uplink.unacknowledgedReliable",
                    ),
                    ("Held (teleport / emote / input)", "uplink.held"),
                    ("Uplink probes sent", "uplink.probes"),
                    ("Uplink round trip (ms)", "uplink.roundTripMs"),
                    ("Input spacing (ms)", "uplink.inputSpacingMs"),
                    ("Input holds", "uplink.inputHolds"),
                    ("Inputs held in total (ms)", "uplink.inputHeldMs"),
                    ("Longest input hold (ms)", "uplink.longestInputHoldMs"),
                    ("Input budget overruns", "uplink.inputBudgetOverruns"),
                    ("Discrete budget overruns", "uplink.discreteBudgetOverruns"),
                ],
                actions: &[],
                inputs: &inputs,
            });
    }
}

#[derive(Resource, Default)]
struct PeerLookup(Option<Address>);

/// Select the wallet whose peer and emote `/pulse_state` describes.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/pulse_lookup")]
struct PulseLookup {
    wallet: String,
}

fn pulse_lookup(mut input: ConsoleCommand<PulseLookup>, mut lookup: ResMut<PeerLookup>) {
    if let Some(Ok(command)) = input.take() {
        let Some(wallet) = command.wallet.as_h160() else {
            input.reply_failed("Expected a wallet address");
            return;
        };
        lookup.0 = Some(wallet);
        input.reply_ok(format!("Tracking {wallet:#x}"));
    }
}

/// Read the connection lifecycle, protocol payload rates and decoder state.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/pulse_state")]
struct PulseState;

fn pulse_state(
    mut input: ConsoleCommand<PulseState>,
    session: Option<Res<PulseSession>>,
    no_render: Option<Res<common::structs::NoRenderApp>>,
    lookup: Res<PeerLookup>,
    scene_animation: Res<crate::global_crdt::PulseCarriesSceneAnimation>,
    time: Res<Time>,
) {
    if let Some(Ok(_)) = input.take() {
        let state = session
            .as_deref()
            .map_or("unconfigured", |session| session.state.label());
        let link = session.as_ref().and_then(|s| s.link.as_ref());
        let traffic = link
            .map(|link| link.traffic.last_second())
            .unwrap_or_default();
        let second = time.elapsed_secs_f64() as u64;
        let resyncs = session
            .as_ref()
            .map(|session| {
                session
                    .resyncs
                    .iter()
                    .filter(|(stamp, _)| second.saturating_sub(*stamp) < 60)
                    .map(|(_, count)| u64::from(*count))
                    .sum::<u64>()
            })
            .unwrap_or_default();
        let peer = lookup.0.and_then(|wallet| {
            session
                .as_ref()
                .and_then(|s| s.decoder.peer(wallet, Instant::now()))
        });
        let emote = lookup.0.map(|_| emote_text(peer.as_ref()));
        let connection = session
            .as_deref()
            .ok_or("Pulse is not configured")
            .and_then(|s| s.connection_enabled(no_render.is_some()));
        let mut unavailable = json!({
            "emote": "Select a peer wallet to inspect its emote",
            "peer": lookup.0.map_or("Select a peer wallet to inspect it", |_| "Peer not known"),
        });
        if let Err(reason) = connection {
            unavailable["connectionEnabled"] = json!(reason);
        }
        if session.is_none() {
            unavailable["connection"] = json!("Pulse is not configured");
        }
        let (uplink, uplink_unavailable) =
            uplink_json(link.map(|link| link.uplink()), cfg!(target_arch = "wasm32"));
        if let Some(reason) = uplink_unavailable {
            unavailable["uplink"] = json!(reason);
        }
        input.reply_ok(json!({
            "connectionEnabled": connection.ok(),
            "state": state, "authenticated": matches!(session.as_deref().map(|s| &s.state), Some(Connection::Established)),
            "sentBytes": traffic.sent.bytes, "sentPackets": traffic.sent.packets, "receivedBytes": traffic.received.bytes,
            "receivedPackets": traffic.received.packets, "resyncs": resyncs,
            "pendingResyncs": session.as_ref().map_or(0, |s| s.decoder.pending_resync.len()),
            "peers": session.as_ref().map_or(0, |s| s.decoder.wallets.len()),
            "connection": session.as_ref().map(|s| s.decoder.connection_counters()),
            "wallet": lookup.0.map(|wallet| format!("{wallet:#x}")), "peer": peer, "emote": emote,
            "uplink": uplink,
            "sceneAnimation": scene_animation.0,
            "unavailable": unavailable,
        }).to_string());
    }
}

/// The selected peer's emote in words.
fn emote_text(peer: Option<&PeerSnapshot>) -> &str {
    match peer {
        Some(peer) if peer.present => peer.emote.as_deref().unwrap_or("not emoting"),
        _ => "peer not present",
    }
}

/// The uplink readout: `link` is `None` without a connection, `Some(None)` before the driver
/// reports. Null with the reason when there is nothing to show. The `web` driver has no gate and
/// reports only its queued reliable writes and a waiting input; its other fields are absent, with
/// the reason.
fn uplink_json(
    link: Option<Option<UplinkSnapshot>>,
    web: bool,
) -> (serde_json::Value, Option<&'static str>) {
    match link {
        None => (serde_json::Value::Null, Some("No Pulse connection")),
        Some(Some(snapshot)) if web => (
            json!({
                "unacknowledgedReliable": snapshot.unacknowledged_reliable,
                "held": [snapshot.held_teleport, snapshot.held_emote, snapshot.held_input],
                "inputBudgetOverruns": snapshot.input_budget_overruns,
                "discreteBudgetOverruns": snapshot.discrete_budget_overruns,
            }),
            Some("WebTransport exposes no acknowledgements: the web build has no uplink gate"),
        ),
        Some(None) => (
            serde_json::Value::Null,
            Some("The driver has not reported yet"),
        ),
        Some(Some(snapshot)) => (
            json!({
                "stalled": snapshot.stalled,
                "unacknowledgedReliable": snapshot.unacknowledged_reliable,
                "held": [snapshot.held_teleport, snapshot.held_emote, snapshot.held_input],
                "probes": snapshot.probes,
                "roundTripMs": snapshot.round_trip.as_millis() as u64,
                "inputSpacingMs": snapshot.input_spacing.as_millis() as u64,
                "inputHolds": snapshot.input_holds,
                "inputHeldMs": snapshot.input_held_for.as_millis() as u64,
                "longestInputHoldMs": snapshot.longest_input_hold.as_millis() as u64,
                "inputBudgetOverruns": snapshot.input_budget_overruns,
                "discreteBudgetOverruns": snapshot.discrete_budget_overruns,
            }),
            None,
        ),
    }
}

/// List the Pulse peers held and lately departed, with what the decoder counted for each.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/pulse_peers")]
struct PulsePeers;

fn pulse_peers(mut input: ConsoleCommand<PulsePeers>, session: Option<Res<PulseSession>>) {
    if let Some(Ok(_)) = input.take() {
        match session {
            Some(session) => {
                input.reply_ok(pulse_peers_json(&session.decoder, Instant::now()).to_string())
            }
            None => input.reply_failed("Pulse is not configured"),
        }
    }
}

/// The `/pulse_peers` reply: the connection's counters and every peer the decoder describes.
fn pulse_peers_json(decoder: &PulseDecoder, now: Instant) -> serde_json::Value {
    json!({
        "clockEpoch": decoder.clock_epoch,
        "connection": decoder.connection_counters(),
        "peers": decoder.peers(now),
    })
}

#[derive(clap::ValueEnum, Clone)]
enum Operation {
    Connect,
    Disconnect,
}

/// Pause or resume the player connection. A terminal disconnect holds until the realm changes.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/pulse_connection")]
struct PulseConnection {
    operation: Operation,
}

fn pulse_connection(
    mut input: ConsoleCommand<PulseConnection>,
    session: Option<ResMut<PulseSession>>,
    no_render: Option<Res<common::structs::NoRenderApp>>,
    mut commands: Commands,
) {
    let Some(Ok(command)) = input.take() else {
        return;
    };
    let Some(mut session) = session else {
        input.reply_failed("Pulse is not configured");
        return;
    };
    let enabled = matches!(command.operation, Operation::Connect);
    match session.set_connection_enabled(enabled, no_render.is_some(), &mut commands) {
        Ok(()) if enabled => input.reply_ok("Pulse connection enabled"),
        Ok(()) => input.reply_ok("Pulse paused"),
        Err(reason) => input.reply_failed(reason),
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn the_uplink_readout_shows_what_the_gate_holds() {
        let (value, unavailable) = uplink_json(
            Some(Some(UplinkSnapshot {
                stalled: true,
                unacknowledged_reliable: 8,
                held_teleport: true,
                held_emote: false,
                held_input: true,
                probes: 3,
                round_trip: Duration::from_millis(820),
                input_spacing: Duration::from_millis(177),
                input_holds: 2,
                input_held_for: Duration::from_millis(450),
                longest_input_hold: Duration::from_millis(300),
                input_budget_overruns: 4,
                discrete_budget_overruns: 1,
            })),
            false,
        );

        assert_eq!(
            value,
            json!({
                "stalled": true,
                "unacknowledgedReliable": 8,
                "held": [true, false, true],
                "probes": 3,
                "roundTripMs": 820,
                "inputSpacingMs": 177,
                "inputHolds": 2,
                "inputHeldMs": 450,
                "longestInputHoldMs": 300,
                "inputBudgetOverruns": 4,
                "discreteBudgetOverruns": 1,
            })
        );
        assert_eq!(unavailable, None);
    }

    #[test]
    fn the_uplink_readout_says_why_it_is_empty() {
        for web in [false, true] {
            assert_eq!(
                uplink_json(None, web),
                (serde_json::Value::Null, Some("No Pulse connection"))
            );
            let (value, reason) = uplink_json(Some(None), web);
            assert_eq!(value, serde_json::Value::Null);
            assert!(reason.is_some());
        }
    }

    /// The web driver has no gate: only its queued writes and a waiting input are shown, and the
    /// gate's fields are absent with the reason.
    #[test]
    fn the_web_uplink_readout_shows_only_what_it_measures() {
        let (value, unavailable) = uplink_json(
            Some(Some(UplinkSnapshot {
                unacknowledged_reliable: 12,
                held_input: true,
                input_budget_overruns: 3,
                ..UplinkSnapshot::default()
            })),
            true,
        );

        assert_eq!(
            value,
            json!({
                "unacknowledgedReliable": 12,
                "held": [false, false, true],
                "inputBudgetOverruns": 3,
                "discreteBudgetOverruns": 0,
            })
        );
        assert!(unavailable.is_some());
    }

    /// A decoder that has taken in one join of `WALLET`.
    fn decoder_with_one_join(now: Instant) -> PulseDecoder {
        let mut decoder = PulseDecoder::new(PulseParcelGrid::default());
        decoder.handle_at(
            pulse::ServerMessage {
                message: Some(pulse::server_message::Message::PlayerJoined(
                    pulse::PlayerJoined {
                        user_id: WALLET.to_owned(),
                        profile_version: 1,
                        state: Some(pulse::PlayerStateFull {
                            subject_id: 7,
                            sequence: 1,
                            server_tick: 1000,
                            state: Some(pulse::PlayerState::default()),
                        }),
                        realm: "home".to_owned(),
                    },
                )),
            },
            now,
        );
        decoder
    }

    /// Hex letters, so a checksummed spelling would differ from the lowercase one.
    const WALLET: &str = "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD";

    #[test]
    fn pulse_peers_lists_each_peer_with_its_counters() {
        let now = Instant::now();
        let decoder = decoder_with_one_join(now);

        let value = pulse_peers_json(&decoder, now);

        assert_eq!(
            value["peers"][0]["wallet"],
            "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd"
        );
        assert_eq!(value["peers"][0]["present"], true);
        assert_eq!(value["peers"][0]["subjectId"], 7);
        assert_eq!(value["peers"][0]["counters"]["joins"], 1);
        assert_eq!(value["connection"]["messagesReceived"], 1);
        assert_eq!(value["clockEpoch"], 0);
    }

    /// The counters that count decoded outcomes, not messages, say so in their names: comms-e2e's
    /// `deltas`, `fullStates` and `unknownSubjectMessages` count messages.
    #[test]
    fn outcome_counters_are_named_for_what_they_count() {
        let now = Instant::now();
        let decoder = decoder_with_one_join(now);

        let value = pulse_peers_json(&decoder, now);

        let counters = &value["peers"][0]["counters"];
        assert_eq!(counters["deltasApplied"], 0);
        assert_eq!(counters["fullStatesApplied"], 0);
        assert!(counters.get("deltas").is_none());
        assert!(counters.get("fullStates").is_none());
        assert_eq!(value["connection"]["unknownSubjectStates"], 0);
        assert!(value["connection"].get("unknownSubjectMessages").is_none());
    }

    #[test]
    fn the_selected_peers_emote_is_put_in_words() {
        let now = Instant::now();
        let decoder = decoder_with_one_join(now);
        let mut peer = decoder.peer(WALLET.parse().unwrap(), now).unwrap();

        assert_eq!(emote_text(None), "peer not present");
        assert_eq!(emote_text(Some(&peer)), "not emoting");
        peer.emote = Some("wave".to_owned());
        assert_eq!(emote_text(Some(&peer)), "wave");
        // Departed: still described, with what was counted for it.
        peer.present = false;
        peer.emote = None;
        assert_eq!(emote_text(Some(&peer)), "peer not present");
    }

    /// The panel's selector and `/pulse_state`, as a tester drives them.
    #[test]
    fn pulse_state_describes_the_peer_looked_up() {
        use std::sync::{mpsc, Arc};

        use bevy_console::ConsoleCommandEntered;

        let mut app = App::new();
        app.add_plugins((
            MinimalPlugins,
            console::ConsolePlugin {
                add_bevy_console: false,
            },
            PulseDebugPlugin,
        ))
        .init_resource::<crate::global_crdt::PulseCarriesSceneAnimation>();
        app.update();
        let mut run = |name: &str, args: &[&str]| {
            let (tx, rx) = mpsc::channel();
            app.world_mut().send_event(ConsoleCommandEntered {
                command_name: name.into(),
                args: args.iter().map(|arg| (*arg).to_owned()).collect(),
                responder: Some(Arc::new(move |result| tx.send(result).unwrap())),
            });
            app.update();
            rx.try_recv().expect("the command replies").unwrap()
        };

        let state: serde_json::Value = serde_json::from_str(&run("/pulse_state", &[])).unwrap();
        assert_eq!(state["peer"], serde_json::Value::Null);
        assert_eq!(
            state["unavailable"]["peer"],
            "Select a peer wallet to inspect it"
        );

        run("/pulse_lookup", &[WALLET]);
        let state: serde_json::Value = serde_json::from_str(&run("/pulse_state", &[])).unwrap();
        assert_eq!(state["wallet"], WALLET.to_lowercase());
        assert_eq!(state["peer"], serde_json::Value::Null);
        assert_eq!(state["unavailable"]["peer"], "Peer not known");
        assert_eq!(state["emote"], "peer not present");
    }
}
