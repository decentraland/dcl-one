//! The commands `join` reads and the data packets it publishes and reports. A published packet is
//! an rfc4 `Packet.scene_driven_animation`, framed as the explorer frames the scene-driven
//! animation it sends to its LiveKit rooms; a received packet is reported with its rfc4 message
//! decoded where it is one.

use std::fmt::Display;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context};
use dcl_component::proto_components::kernel::comms::rfc4;
use livekit::prelude::DataPacketKind;
use prost::Message as _;
use serde_json::{json, Map, Value};

/// A line of standard input, as `join` reads it.
#[derive(Debug, PartialEq, Eq)]
pub enum Command<'a> {
    Status,
    /// `leave`, or the end of input.
    Leave,
    /// `publish` and the arguments after it.
    Publish(&'a str),
    /// A blank line.
    Blank,
    Unknown(&'a str),
}

/// Reads one line of standard input; `None` is the end of input.
pub fn command(line: Option<&str>) -> Command<'_> {
    let Some(line) = line.map(str::trim) else {
        return Command::Leave;
    };
    match line {
        "" => Command::Blank,
        "status" => Command::Status,
        "leave" => Command::Leave,
        _ if line.split_whitespace().next() == Some("publish") => {
            Command::Publish(&line["publish".len()..])
        }
        _ => Command::Unknown(line),
    }
}

/// The fields a `publish` command takes: every `SceneDrivenAnimation` field, and `reliable`.
const PUBLISH_FIELDS: &[&str] = &[
    "scene_hash",
    "content_hash",
    "speed",
    "playback_time",
    "transition_seconds",
    "loop",
    "sound_content_hashes",
    "origin_address",
    "idle",
    "tilt_pitch",
    "tilt_roll",
    "sequence",
    "reliable",
];

/// What a `publish` command sends.
#[derive(Debug)]
pub struct Publish {
    pub payload: Vec<u8>,
    pub sequence: u32,
    /// The reliable data channel instead of the lossy one the explorer uses.
    pub reliable: bool,
}

impl Publish {
    /// The event that answers the command once the send returned `sent` at `wall_ms`:
    /// `published`, or an `error` when it failed.
    pub fn answer(&self, wall_ms: f64, sent: Result<(), impl Display>) -> Value {
        match sent {
            Ok(()) => json!({
                "event": "published",
                "wall_ms": wall_ms,
                "message": "scene_driven_animation",
                "sequence": self.sequence,
                "kind": kind_name(self.reliable),
                "bytes": self.payload.len(),
            }),
            Err(error) => {
                json!({ "event": "error", "message": format!("publish failed: {error}") })
            }
        }
    }
}

/// The event that answers a `publish` command whose arguments were refused.
pub fn refused(error: &anyhow::Error) -> Value {
    json!({ "event": "error", "message": format!("publish: {error:#}") })
}

fn kind_name(reliable: bool) -> &'static str {
    if reliable {
        "reliable"
    } else {
        "lossy"
    }
}

/// Milliseconds since the Unix epoch, to the microsecond: one clock for every process on the
/// machine, so a test can line up what this client and the others saw.
pub fn wall_ms() -> f64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    (since.as_micros() as f64) / 1000.0
}

/// Reads the arguments of a `publish` command: a JSON object of `SceneDrivenAnimation` fields
/// under their protocol names, plus `reliable` (false unless given). An absent `sequence` is the
/// one after `last_sequence`; an absent `origin_address` is `own_address`, and a null one leaves
/// it out. `last_sequence` becomes the sequence sent.
pub fn parse_publish(
    arguments: &str,
    own_address: &str,
    last_sequence: &mut u32,
) -> anyhow::Result<Publish> {
    let arguments = arguments.trim();
    let fields = if arguments.is_empty() {
        Map::new()
    } else {
        match serde_json::from_str(arguments).context("publish takes a JSON object")? {
            Value::Object(fields) => fields,
            _ => bail!("publish takes a JSON object"),
        }
    };
    if let Some(key) = fields
        .keys()
        .find(|key| !PUBLISH_FIELDS.contains(&key.as_str()))
    {
        bail!("publish has no field {key}");
    }
    let present = |key: &str| fields.get(key).filter(|value| !value.is_null());
    let text = |key: &str| -> anyhow::Result<Option<String>> {
        present(key)
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| anyhow!("{key} is not a string"))
            })
            .transpose()
    };
    let number = |key: &str| -> anyhow::Result<Option<f32>> {
        present(key)
            .map(|value| {
                value
                    .as_f64()
                    .map(|number| number as f32)
                    .filter(|number| number.is_finite())
                    .ok_or_else(|| anyhow!("{key} is not a finite f32 number"))
            })
            .transpose()
    };
    let flag = |key: &str| -> anyhow::Result<Option<bool>> {
        present(key)
            .map(|value| {
                value
                    .as_bool()
                    .ok_or_else(|| anyhow!("{key} is not true or false"))
            })
            .transpose()
    };

    let sequence = match present("sequence") {
        None => last_sequence.wrapping_add(1),
        Some(value) => value
            .as_u64()
            .and_then(|number| u32::try_from(number).ok())
            .ok_or_else(|| anyhow!("sequence is not a 32-bit unsigned integer"))?,
    };
    let origin_address = match fields.get("origin_address") {
        None => Some(own_address.to_owned()),
        Some(_) => text("origin_address")?,
    };
    let sound_content_hashes = match present("sound_content_hashes") {
        None => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| {
                item.as_str().map(str::to_owned).ok_or_else(|| {
                    anyhow!("sound_content_hashes holds a value that is not a string")
                })
            })
            .collect::<anyhow::Result<_>>()?,
        Some(_) => bail!("sound_content_hashes is not a list"),
    };
    let animation = rfc4::SceneDrivenAnimation {
        scene_hash: text("scene_hash")?,
        content_hash: text("content_hash")?,
        speed: number("speed")?,
        playback_time: number("playback_time")?,
        transition_seconds: number("transition_seconds")?,
        r#loop: flag("loop")?,
        sound_content_hashes,
        origin_address,
        idle: flag("idle")?,
        tilt_pitch: number("tilt_pitch")?,
        tilt_roll: number("tilt_roll")?,
        sequence: Some(sequence),
    };
    let reliable = flag("reliable")?.unwrap_or(false);
    *last_sequence = sequence;
    Ok(Publish {
        payload: rfc4::Packet {
            message: Some(rfc4::packet::Message::SceneDrivenAnimation(animation)),
            protocol_version: 100,
        }
        .encode_to_vec(),
        sequence,
        reliable,
    })
}

/// The fields of a scene-driven animation that are set, under their protocol names.
fn animation_fields(animation: &rfc4::SceneDrivenAnimation) -> Map<String, Value> {
    let mut fields = Map::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            fields.insert(key.to_owned(), value);
        }
    };
    put("scene_hash", animation.scene_hash.clone().map(Value::from));
    put(
        "content_hash",
        animation.content_hash.clone().map(Value::from),
    );
    put("speed", animation.speed.map(Value::from));
    put("playback_time", animation.playback_time.map(Value::from));
    put(
        "transition_seconds",
        animation.transition_seconds.map(Value::from),
    );
    put("loop", animation.r#loop.map(Value::from));
    put(
        "sound_content_hashes",
        (!animation.sound_content_hashes.is_empty())
            .then(|| Value::from(animation.sound_content_hashes.clone())),
    );
    put(
        "origin_address",
        animation.origin_address.clone().map(Value::from),
    );
    put("idle", animation.idle.map(Value::from));
    put("tilt_pitch", animation.tilt_pitch.map(Value::from));
    put("tilt_roll", animation.tilt_roll.map(Value::from));
    put("sequence", animation.sequence.map(Value::from));
    fields
}

fn message_name(message: &rfc4::packet::Message) -> &'static str {
    use rfc4::packet::Message;
    match message {
        Message::Position(_) => "position",
        Message::ProfileVersion(_) => "profile_version",
        Message::ProfileRequest(_) => "profile_request",
        Message::ProfileResponse(_) => "profile_response",
        Message::Chat(_) => "chat",
        Message::Scene(_) => "scene",
        Message::Voice(_) => "voice",
        Message::Movement(_) => "movement",
        Message::PlayerEmote(_) => "player_emote",
        Message::SceneEmote(_) => "scene_emote",
        Message::MovementCompressed(_) => "movement_compressed",
        Message::LookAtPosition(_) => "look_at_position",
        Message::Reaction(_) => "reaction",
        Message::ChatReaction(_) => "chat_reaction",
        Message::SceneDrivenAnimation(_) => "scene_driven_animation",
    }
}

/// The `data` event for a received packet, handled at `wall_ms`. The sender is the identity the
/// packet names, or the sending participant's when it names none. `message` names its rfc4
/// message, or is null when the payload is not an rfc4 packet; a scene-driven animation also
/// carries its fields.
pub fn data_event(
    packet_identity: Option<&str>,
    participant_identity: Option<&str>,
    topic: Option<&str>,
    kind: DataPacketKind,
    payload: &[u8],
    wall_ms: f64,
) -> Value {
    let identity = packet_identity
        .filter(|identity| !identity.is_empty())
        .or(participant_identity);
    let message = rfc4::Packet::decode(payload)
        .ok()
        .and_then(|packet| packet.message);
    let mut event = json!({
        "event": "data",
        "wall_ms": wall_ms,
        "identity": identity,
        "topic": topic,
        "kind": kind_name(matches!(kind, DataPacketKind::Reliable)),
        "bytes": payload.len(),
        "message": message.as_ref().map(message_name),
    });
    if let Some(rfc4::packet::Message::SceneDrivenAnimation(animation)) = &message {
        event["scene_driven_animation"] = Value::Object(animation_fields(animation));
    }
    event
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "0x00000000000000000000000000000000000000aa";

    fn decoded(publish: &Publish) -> rfc4::SceneDrivenAnimation {
        let packet = rfc4::Packet::decode(publish.payload.as_slice()).unwrap();
        assert_eq!(packet.protocol_version, 100);
        match packet.message {
            Some(rfc4::packet::Message::SceneDrivenAnimation(animation)) => animation,
            other => panic!("not a scene-driven animation: {other:?}"),
        }
    }

    #[test]
    fn a_publish_command_encodes_the_explorers_packet() {
        let mut last = 0;
        let publish = parse_publish(
            r#"{"scene_hash":"bafyscene","content_hash":"bafyclip","speed":1.5,"loop":true,
                "transition_seconds":0.25,"idle":false,"tilt_pitch":2,"tilt_roll":-3,
                "playback_time":0.5,"sound_content_hashes":["bafysound"]}"#,
            ME,
            &mut last,
        )
        .unwrap();
        assert!(
            !publish.reliable,
            "the explorer sends it on the lossy channel"
        );
        assert_eq!((publish.sequence, last), (1, 1));
        assert_eq!(
            decoded(&publish),
            rfc4::SceneDrivenAnimation {
                scene_hash: Some("bafyscene".to_owned()),
                content_hash: Some("bafyclip".to_owned()),
                speed: Some(1.5),
                playback_time: Some(0.5),
                transition_seconds: Some(0.25),
                r#loop: Some(true),
                sound_content_hashes: vec!["bafysound".to_owned()],
                origin_address: Some(ME.to_owned()),
                idle: Some(false),
                tilt_pitch: Some(2.0),
                tilt_roll: Some(-3.0),
                sequence: Some(1),
            }
        );
    }

    #[test]
    fn the_sequence_counts_on_from_the_last_one_sent() {
        let mut last = 0;
        assert_eq!(parse_publish("", ME, &mut last).unwrap().sequence, 1);
        assert_eq!(
            parse_publish(r#"{"sequence":40}"#, ME, &mut last)
                .unwrap()
                .sequence,
            40
        );
        assert_eq!(parse_publish("{}", ME, &mut last).unwrap().sequence, 41);
        // a replayed older sequence is sent as given, and the count follows it
        assert_eq!(
            parse_publish(r#"{"sequence":7}"#, ME, &mut last)
                .unwrap()
                .sequence,
            7
        );
        assert_eq!(parse_publish("{}", ME, &mut last).unwrap().sequence, 8);
        last = u32::MAX;
        assert_eq!(parse_publish("{}", ME, &mut last).unwrap().sequence, 0);
    }

    #[test]
    fn a_clear_a_foreign_origin_and_the_reliable_channel_are_sent_as_asked() {
        let mut last = 0;
        let clear = parse_publish(r#"{"scene_hash":""}"#, ME, &mut last).unwrap();
        assert_eq!(decoded(&clear).scene_hash.as_deref(), Some(""));
        assert_eq!(decoded(&clear).content_hash, None);
        let foreign = parse_publish(
            r#"{"origin_address":"0xbb","reliable":true}"#,
            ME,
            &mut last,
        )
        .unwrap();
        assert!(foreign.reliable);
        assert_eq!(decoded(&foreign).origin_address.as_deref(), Some("0xbb"));
        let without = parse_publish(r#"{"origin_address":null}"#, ME, &mut last).unwrap();
        assert_eq!(decoded(&without).origin_address, None);
    }

    #[test]
    fn a_malformed_publish_command_is_refused_and_keeps_the_sequence() {
        let mut last = 5;
        for bad in [
            "[1]",
            "not json",
            r#"{"speeed":1}"#,
            r#"{"speed":"fast"}"#,
            r#"{"loop":1}"#,
            r#"{"sequence":-1}"#,
            r#"{"sequence":4294967296}"#,
            r#"{"sound_content_hashes":"bafysound"}"#,
            r#"{"sound_content_hashes":[1]}"#,
            r#"{"scene_hash":3}"#,
            r#"{"tilt_roll":-1e39}"#,
        ] {
            assert!(parse_publish(bad, ME, &mut last).is_err(), "{bad}");
        }
        assert_eq!(last, 5);
    }

    #[test]
    fn a_number_out_of_f32_range_is_refused() {
        let mut last = 0;
        let error = parse_publish(r#"{"speed":1e40}"#, ME, &mut last).unwrap_err();
        assert_eq!(error.to_string(), "speed is not a finite f32 number");
        assert_eq!(last, 0);
        let largest = parse_publish(r#"{"speed":3.4e38}"#, ME, &mut last).unwrap();
        assert_eq!(decoded(&largest).speed, Some(3.4e38));
    }

    #[test]
    fn a_received_animation_reports_the_fields_it_was_published_with() {
        let arguments = r#"{"scene_hash":"bafyscene","content_hash":"bafyclip","speed":1.5,
            "loop":true,"transition_seconds":0.25,"sequence":9}"#;
        let publish = parse_publish(arguments, ME, &mut 0).unwrap();
        let event = data_event(
            Some(ME),
            None,
            None,
            DataPacketKind::Lossy,
            &publish.payload,
            12.5,
        );
        assert_eq!(event["event"], "data");
        assert_eq!(event["identity"], ME);
        assert_eq!(event["topic"], Value::Null);
        assert_eq!(event["kind"], "lossy");
        assert_eq!(event["bytes"], publish.payload.len());
        assert_eq!(event["wall_ms"], 12.5);
        assert_eq!(event["message"], "scene_driven_animation");
        let mut expected: Value = serde_json::from_str(arguments).unwrap();
        expected["origin_address"] = ME.into();
        assert_eq!(event["scene_driven_animation"], expected);
    }

    #[test]
    fn other_payloads_are_named_or_left_undecoded() {
        let position = rfc4::Packet {
            message: Some(rfc4::packet::Message::Position(rfc4::Position::default())),
            protocol_version: 100,
        }
        .encode_to_vec();
        let event = data_event(
            Some("0xbb"),
            None,
            Some("t"),
            DataPacketKind::Reliable,
            &position,
            1.0,
        );
        assert_eq!(event["message"], "position");
        assert_eq!(event["kind"], "reliable");
        assert_eq!(event["topic"], "t");
        assert!(event.get("scene_driven_animation").is_none());
        let event = data_event(
            None,
            None,
            None,
            DataPacketKind::Lossy,
            &[0xff, 0xff, 0xff],
            1.0,
        );
        assert_eq!(event["message"], Value::Null);
        assert_eq!(event["identity"], Value::Null);
    }

    #[test]
    fn a_line_of_input_is_read_as_its_command() {
        assert_eq!(command(Some("status")), Command::Status);
        assert_eq!(command(Some("  leave ")), Command::Leave);
        assert_eq!(command(None), Command::Leave);
        assert_eq!(command(Some("   ")), Command::Blank);
        assert_eq!(
            command(Some(r#"publish {"speed":1}"#)),
            Command::Publish(r#" {"speed":1}"#)
        );
        assert_eq!(command(Some("publish\t{}")), Command::Publish("\t{}"));
        assert_eq!(command(Some(" publish ")), Command::Publish(""));
        // the arguments after the word reach the parser whole
        let Command::Publish(arguments) = command(Some(r#"publish {"sequence":3}"#)) else {
            panic!("not a publish command");
        };
        assert_eq!(parse_publish(arguments, ME, &mut 0).unwrap().sequence, 3);
        for other in ["publisher {}", "publish{}", "status now", "dance"] {
            assert_eq!(command(Some(other)), Command::Unknown(other), "{other}");
        }
    }

    #[test]
    fn a_publish_is_answered_with_published_or_an_error() {
        let publish = parse_publish(r#"{"sequence":12,"reliable":true}"#, ME, &mut 0).unwrap();
        assert_eq!(
            publish.answer(7.25, Ok::<(), &str>(())),
            json!({
                "event": "published",
                "wall_ms": 7.25,
                "message": "scene_driven_animation",
                "sequence": 12,
                "kind": "reliable",
                "bytes": publish.payload.len(),
            })
        );
        assert_eq!(
            publish.answer(7.25, Err("the room is closed")),
            json!({ "event": "error", "message": "publish failed: the room is closed" })
        );
        let error = parse_publish(r#"{"speeed":1}"#, ME, &mut 0).unwrap_err();
        assert_eq!(
            refused(&error),
            json!({ "event": "error", "message": "publish: publish has no field speeed" })
        );
    }

    #[test]
    fn a_received_packet_names_its_sender_and_channel() {
        let payload = parse_publish("{}", ME, &mut 0).unwrap().payload;
        let sender = |packet: Option<&str>, participant: Option<&str>| {
            data_event(
                packet,
                participant,
                None,
                DataPacketKind::Lossy,
                &payload,
                1.0,
            )["identity"]
                .clone()
        };
        assert_eq!(sender(Some("0xaa"), Some("0xbb")), "0xaa");
        assert_eq!(sender(Some(""), Some("0xbb")), "0xbb");
        assert_eq!(sender(None, Some("0xbb")), "0xbb");
        assert_eq!(sender(Some(""), None), Value::Null);
        let kind = |kind| data_event(None, None, None, kind, &payload, 1.0)["kind"].clone();
        assert_eq!(kind(DataPacketKind::Lossy), "lossy");
        assert_eq!(kind(DataPacketKind::Reliable), "reliable");
    }
}
