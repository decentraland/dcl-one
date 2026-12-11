//! A subject's scene-driven animation rides its movement: the server holds the clip, publishes an
//! input that changes only the clip, and sends an observer every change in the delta of its sweep.
//! Clips and sounds are scene files, named by a key in place of their hashes.
use super::*;

use crate::protocol::pulse::decentraland::pulse::{
    EmoteStart, SceneAnimation, SceneAnimationChange, SceneAnimationFlags, SceneContentRegistration,
};
use crate::pulse::messages::spec;
use crate::pulse::simulation::OutgoingMessage;

/// The index subject 1 registers each clip under.
const WALK: u32 = 1;
const JUMP: u32 = 2;
const FALL: u32 = 3;
const LAND: u32 = 4;
const STEP: u32 = 5;
const CLIPS: [(u32, &str); 5] = [
    (WALK, "walk"),
    (JUMP, "jump"),
    (FALL, "fall"),
    (LAND, "land"),
    (STEP, "step"),
];

fn registration(index: u32, content: &str) -> Vec<u8> {
    client_msg(client_message::Message::SceneContent(
        SceneContentRegistration {
            index,
            scene_hash: "scene".into(),
            content_hash: content.into(),
        },
    ))
}

fn clip(index: u32) -> SceneAnimation {
    SceneAnimation {
        clip: Some(index),
        speed: Some(spec::SCENE_ANIMATION_SPEED.encode(1.0)),
        transition_seconds: Some(spec::SCENE_ANIMATION_TRANSITION.encode(0.2)),
        flags: Some(SceneAnimationFlags::SafLoop as u32),
        tilt_pitch: Some(spec::SCENE_ANIMATION_TILT.encode(0.0)),
        tilt_roll: Some(spec::SCENE_ANIMATION_TILT.encode(0.0)),
        ..Default::default()
    }
}

fn input(anim: Option<SceneAnimation>) -> Vec<u8> {
    client_msg(client_message::Message::Input(PlayerStateInput {
        state: Some(PlayerState {
            scene_animation: anim,
            ..valid_state(0)
        }),
    }))
}

/// Peers 0 and 1 in one realm, standing still: 1 moves, 0 observes and already holds 1.
fn observed_pair() -> PulseServer {
    let mut srv = PulseServer::with_config(4, 20, &[50], true);
    for peer in [0, 1] {
        authed(&mut srv, peer, &format!("wallet-{peer}"));
        srv.dispatch(
            peer,
            0,
            &client_msg(client_message::Message::Teleport(teleport_request(
                0, "realm",
            ))),
            0,
            1000,
        );
    }
    srv.peers.get_mut(&0).unwrap().features = FEATURE_SCENE_ANIMATION;
    srv.simulate(1050);
    for (index, content) in CLIPS {
        assert_eq!(
            srv.dispatch(1, 0, &registration(index, content), 0, 1060),
            Action::Applied
        );
    }
    srv.dispatch(1, 0, &input(None), 0, 1100);
    srv.simulate(1150);
    srv
}

/// The id the server gave the file subject 1 registered under `index`.
fn id(srv: &PulseServer, index: u32) -> u32 {
    srv.board
        .scene_content(1)
        .get(index)
        .expect("registered")
        .id
}

/// The keys observer 0 was sent, as (id, content hash).
fn sent_keys(out: &[OutgoingMessage]) -> Vec<(u32, String)> {
    out.iter()
        .filter_map(|m| match &m.message.message {
            Some(server_message::Message::SceneContentKey(key)) if m.target == 0 => {
                assert_eq!(key.scene_hash, "scene");
                Some((key.id, key.content_hash.clone()))
            }
            _ => None,
        })
        .collect()
}

/// The animation changes in the delta observer 0 was sent for subject 1: `None` when no delta was
/// sent.
fn sent_changes(out: &[OutgoingMessage]) -> Option<Vec<SceneAnimationChange>> {
    out.iter().find_map(|m| match &m.message.message {
        Some(server_message::Message::PlayerStateDelta(d))
            if m.target == 0 && d.subject_id == 1 =>
        {
            Some(d.scene_animation_changes.clone())
        }
        _ => None,
    })
}

/// The one animation change of that delta, which came with the delta's own state.
fn sent_animation(out: &[OutgoingMessage]) -> Option<Option<SceneAnimation>> {
    let mut changes = sent_changes(out)?;
    assert!(changes.len() <= 1, "{changes:?}");
    Some(changes.pop().map(|change| {
        assert_eq!(change.age_ms, 0);
        assert_eq!(change.position_x, None, "the delta states the pose");
        change.animation.expect("a change states what changed")
    }))
}

#[test]
fn a_clip_change_alone_is_published_and_sent_in_the_next_delta() {
    let mut srv = observed_pair();
    let walk = clip(WALK);

    let seq = srv.board.last_seq(1);
    srv.dispatch(1, 0, &input(Some(walk.clone())), 0, 1200);
    assert_eq!(srv.board.last_seq(1), seq + 1, "a clip change is news");
    let out = srv.simulate(1250);
    // the observer learns the file behind the id once, and the delta names the id
    assert_eq!(sent_keys(&out), [(id(&srv, WALK), "walk".to_string())]);
    assert_eq!(
        sent_animation(&out),
        Some(Some(SceneAnimation {
            clip: Some(id(&srv, WALK)),
            ..walk.clone()
        }))
    );

    // the same clip again: nothing new
    srv.dispatch(1, 0, &input(Some(walk.clone())), 0, 1300);
    assert_eq!(srv.board.last_seq(1), seq + 1);
    assert_eq!(sent_animation(&srv.simulate(1350)), None);

    // only what changed travels
    let faster = SceneAnimation {
        speed: Some(spec::SCENE_ANIMATION_SPEED.encode(1.5)),
        ..walk.clone()
    };
    srv.dispatch(1, 0, &input(Some(faster)), 0, 1400);
    let out = srv.simulate(1450);
    assert_eq!(sent_keys(&out), [], "the key is sent once");
    assert_eq!(
        sent_animation(&out),
        Some(Some(SceneAnimation {
            speed: Some(spec::SCENE_ANIMATION_SPEED.encode(1.5)),
            ..Default::default()
        }))
    );

    // no clip on the input ends the clip
    srv.dispatch(1, 0, &input(None), 0, 1500);
    assert_eq!(
        sent_animation(&srv.simulate(1550)),
        Some(Some(SceneAnimation {
            clip: Some(0),
            ..Default::default()
        }))
    );
}

/// an observer sent one delta for several inputs still receives every clip change, each with how
/// long ago and where the subject made it
#[test]
fn every_clip_change_between_two_sends_is_listed_with_its_time_and_pose() {
    let mut srv = observed_pair();
    let moved = |index: u32, position_x: u32| {
        client_msg(client_message::Message::Input(PlayerStateInput {
            state: Some(PlayerState {
                scene_animation: Some(clip(index)),
                position_x,
                ..valid_state(0)
            }),
        }))
    };
    let start = valid_state(0).position_x;
    srv.dispatch(1, 0, &moved(JUMP, start + 1), 0, 1200);
    srv.dispatch(1, 0, &moved(JUMP, start + 2), 0, 1210);
    srv.dispatch(1, 0, &moved(FALL, start + 3), 0, 1230);
    srv.dispatch(1, 0, &moved(LAND, start + 4), 0, 1240);

    let out = srv.simulate(1250);
    let changes = sent_changes(&out).expect("a delta");
    let clips: Vec<_> = changes
        .iter()
        .map(|c| {
            (
                c.animation.as_ref().unwrap().clip.unwrap(),
                c.age_ms,
                c.position_x,
            )
        })
        .collect();
    assert_eq!(
        clips,
        [
            (id(&srv, JUMP), 40, Some(start + 1)),
            (id(&srv, FALL), 10, Some(start + 3)),
            (id(&srv, LAND), 0, None),
        ]
    );
    assert_eq!(changes[0].velocity_x, Some(valid_state(0).velocity_x));
    // the observer is told every file the delta names
    let mut keys = sent_keys(&out);
    keys.sort();
    assert_eq!(
        keys,
        [
            (id(&srv, JUMP), "jump".to_string()),
            (id(&srv, FALL), "fall".to_string()),
            (id(&srv, LAND), "land".to_string()),
        ]
    );
}

/// past the most one delta lists, the oldest changes are left out
#[test]
fn a_delta_lists_only_the_latest_changes() {
    let mut srv = observed_pair();
    srv.dispatch(1, 0, &input(Some(clip(WALK))), 0, 1200);
    srv.simulate(1250);
    let total = u16::try_from(crate::pulse::simulation::MAX_SCENE_ANIMATION_CHANGES).unwrap() + 3;
    for n in 0..total {
        let anim = SceneAnimation {
            speed: Some(40 + u32::from(n)),
            ..clip(WALK)
        };
        srv.dispatch(1, 0, &input(Some(anim)), 0, 1300 + u32::from(n));
    }
    let changes = sent_changes(&srv.simulate(1350)).expect("a delta");
    assert_eq!(
        changes.len(),
        crate::pulse::simulation::MAX_SCENE_ANIMATION_CHANGES
    );
    let speeds: Vec<_> = changes
        .iter()
        .map(|c| c.animation.as_ref().unwrap().speed.unwrap())
        .collect();
    assert_eq!(speeds.last(), Some(&(40 + u32::from(total - 1))));
    assert!(speeds.is_sorted());
}

#[test]
fn a_seek_and_sounds_are_sent_once_with_their_counts() {
    let mut srv = observed_pair();
    let walk = clip(WALK);
    srv.dispatch(1, 0, &input(Some(walk.clone())), 0, 1200);
    srv.simulate(1250);

    let seek_and_step = SceneAnimation {
        playback_time: Some(0.5),
        sounds: vec![STEP],
        ..walk.clone()
    };
    srv.dispatch(1, 0, &input(Some(seek_and_step)), 0, 1300);
    let out = srv.simulate(1350);
    assert_eq!(sent_keys(&out), [(id(&srv, STEP), "step".to_string())]);
    assert_eq!(
        sent_animation(&out),
        Some(Some(SceneAnimation {
            playback_time: Some(0.5),
            seek_count: Some(1),
            sounds: vec![id(&srv, STEP)],
            sound_count: Some(1),
            ..Default::default()
        }))
    );

    srv.dispatch(1, 0, &input(Some(walk)), 0, 1400);
    assert_eq!(sent_animation(&srv.simulate(1450)), None);
}

/// an input can outrun the registration of the file it names: it keeps the clip the server holds,
/// and the same input after the registration takes effect
#[test]
fn an_index_the_server_does_not_hold_keeps_the_held_clip() {
    let mut srv = observed_pair();
    let unknown = CLIPS.len() as u32 + 1;
    let seq = srv.board.last_seq(1);

    // nothing held: no clip, and a sound of an unknown index is dropped
    let early = SceneAnimation {
        playback_time: Some(0.5),
        sounds: vec![unknown],
        ..clip(unknown)
    };
    srv.dispatch(1, 0, &input(Some(early)), 0, 1200);
    assert_eq!(
        srv.board.last_seq(1),
        seq,
        "nothing plays, so nothing changed"
    );

    // a clip held: it stays
    srv.dispatch(1, 0, &input(Some(clip(WALK))), 0, 1210);
    srv.dispatch(1, 0, &input(Some(clip(unknown))), 0, 1220);
    assert_eq!(srv.board.last_seq(1), seq + 1);

    srv.dispatch(1, 0, &registration(unknown, "run"), 0, 1230);
    srv.dispatch(1, 0, &input(Some(clip(unknown))), 0, 1240);
    let held = srv.board.try_read(1).unwrap().scene_animation.clone();
    assert_eq!(
        held.clip.as_ref().map(|c| &*c.content.content_hash),
        Some("run")
    );
}

/// an index names one file for the whole connection, and only the latest 256 are held
#[test]
fn an_index_is_registered_once_and_old_ones_retire() {
    let mut srv = observed_pair();
    let refused = Action::Reject {
        reply: None,
        reason: DisconnectReason::InvalidInputField,
    };
    // registered again, and below the last one
    assert_eq!(
        srv.dispatch(1, 0, &registration(WALK, "other"), 0, 1200),
        refused
    );

    let mut srv = observed_pair();
    assert_eq!(
        srv.dispatch(1, 0, &registration(0, "zero"), 0, 1200),
        refused
    );

    let mut srv = observed_pair();
    let far = WALK + crate::pulse::snapshot::SceneContentRegistry::CAPACITY;
    assert_eq!(
        srv.dispatch(1, 0, &registration(far, "far"), 0, 1200),
        Action::Applied
    );
    assert!(srv.board.scene_content(1).get(WALK).is_none(), "retired");
    assert!(srv.board.scene_content(1).get(JUMP).is_some());
}

/// two players that register the same file share its id, so an observer is told it once
#[test]
fn a_file_two_players_use_has_one_id() {
    let mut srv = observed_pair();
    authed(&mut srv, 2, "wallet-2");
    srv.dispatch(2, 0, &registration(7, "walk"), 0, 1200);
    assert_eq!(
        srv.board.scene_content(2).get(7).unwrap().id,
        id(&srv, WALK)
    );
}

#[test]
fn a_joining_observer_is_sent_the_held_clip() {
    let mut srv = observed_pair();
    let walk = clip(WALK);
    srv.dispatch(1, 0, &input(Some(walk.clone())), 0, 1200);
    srv.simulate(1250);

    authed(&mut srv, 2, "wallet-2");
    srv.peers.get_mut(&2).unwrap().features = FEATURE_SCENE_ANIMATION;
    srv.dispatch(
        2,
        0,
        &client_msg(client_message::Message::Teleport(teleport_request(
            0, "realm",
        ))),
        0,
        1300,
    );
    let out = srv.simulate(1350);
    let key = out.iter().position(|m| {
        m.target == 2
            && matches!(&m.message.message, Some(server_message::Message::SceneContentKey(k))
                if k.id == id(&srv, WALK) && k.content_hash == "walk")
    });
    let (at, joined) = out
        .iter()
        .enumerate()
        .find_map(|(at, m)| match &m.message.message {
            Some(server_message::Message::PlayerJoined(j))
                if m.target == 2 && j.user_id == "wallet-1" =>
            {
                Some((
                    at,
                    j.state.as_ref()?.state.as_ref()?.scene_animation.clone()?,
                ))
            }
            _ => None,
        })
        .expect("the joining observer is sent the subject's clip");
    assert!(key.is_some_and(|key| key < at), "the key goes first");
    assert_eq!(
        joined,
        SceneAnimation {
            clip: Some(id(&srv, WALK)),
            seek_count: Some(0),
            sound_count: Some(0),
            ..walk
        }
    );
}

#[test]
fn an_emote_start_keeps_the_clip() {
    let mut srv = observed_pair();
    srv.dispatch(1, 0, &input(Some(clip(WALK))), 0, 1200);
    let bytes = client_msg(client_message::Message::EmoteStart(EmoteStart {
        emote_id: "urn:decentraland:off-chain:base-emotes:wave".into(),
        duration_ms: Some(2000),
        player_state: Some(valid_state(0)),
        mask: None,
    }));
    assert_eq!(srv.dispatch(1, 0, &bytes, 0, 1300), Action::Applied);
    let held = srv.board.try_read(1).unwrap().scene_animation.clone();
    assert_eq!(
        held.clip.as_ref().map(|c| &*c.content.content_hash),
        Some("walk")
    );
}

#[test]
fn a_malformed_animation_or_registration_is_refused() {
    let refused = Action::Reject {
        reply: None,
        reason: DisconnectReason::InvalidInputField,
    };
    for anim in [
        SceneAnimation {
            speed: Some(spec::SCENE_ANIMATION_SPEED.max_code() + 1),
            ..clip(WALK)
        },
        SceneAnimation {
            transition_seconds: Some(spec::SCENE_ANIMATION_TRANSITION.max_code() + 1),
            ..clip(WALK)
        },
        SceneAnimation {
            tilt_pitch: Some(spec::SCENE_ANIMATION_TILT.max_code() + 1),
            ..clip(WALK)
        },
        SceneAnimation {
            tilt_roll: Some(spec::SCENE_ANIMATION_TILT.max_code() + 1),
            ..clip(WALK)
        },
        SceneAnimation {
            playback_time: Some(f32::NAN),
            ..clip(WALK)
        },
        SceneAnimation {
            sounds: vec![STEP; validate::MAX_SCENE_ANIMATION_SOUNDS + 1],
            ..clip(WALK)
        },
    ] {
        let mut srv = PulseServer::new();
        authed(&mut srv, 7, "0xabc");
        assert_eq!(srv.dispatch(7, 0, &input(Some(anim)), 0, 100), refused);
    }
    let long = "x".repeat(validate::MAX_SCENE_CONTENT_HASH_BYTES + 1);
    for content in [long.as_str(), ""] {
        let mut srv = PulseServer::new();
        authed(&mut srv, 7, "0xabc");
        assert_eq!(
            srv.dispatch(7, 0, &registration(1, content), 0, 100),
            refused
        );
    }
}

/// an observer that did not ask for the animation is sent none of it: no clip in a full state, no
/// change list in a delta, no key
#[test]
fn an_observer_without_the_feature_is_sent_no_animation() {
    let mut srv = observed_pair();
    srv.peers.get_mut(&0).unwrap().features = 0;
    authed(&mut srv, 2, "wallet-2");
    srv.dispatch(1, 0, &input(Some(clip(WALK))), 0, 1200);
    srv.dispatch(
        2,
        0,
        &client_msg(client_message::Message::Teleport(teleport_request(
            0, "realm",
        ))),
        0,
        1210,
    );
    let out = srv.simulate(1250);
    assert_eq!(
        sent_changes(&out),
        Some(Vec::new()),
        "a delta, without changes"
    );
    let mut joined_states = 0;
    for m in &out {
        match &m.message.message {
            Some(server_message::Message::SceneContentKey(_)) => panic!("a key to {}", m.target),
            Some(server_message::Message::PlayerJoined(j)) if j.user_id == "wallet-1" => {
                let state = j.state.as_ref().unwrap().state.as_ref().unwrap();
                assert_eq!(state.scene_animation, None);
                joined_states += 1;
            }
            _ => {}
        }
    }
    assert_eq!(joined_states, 1);
}

/// registrations have a budget of their own: one over it is dropped, the peer stays, and its
/// teleports and emotes are not charged
#[test]
fn a_registration_over_its_budget_is_dropped_not_refused() {
    use crate::pulse::hardening::SCENE_CONTENT_BURST;

    let mut srv = observed_pair();
    let first = CLIPS.len() as u32 + 1;
    let (mut applied, mut dropped) = (0, 0);
    for index in first..first + SCENE_CONTENT_BURST + 8 {
        match srv.dispatch(
            1,
            0,
            &registration(index, &format!("clip-{index}")),
            0,
            1200,
        ) {
            Action::Applied => applied += 1,
            Action::Ignore => dropped += 1,
            other => panic!("{other:?}"),
        }
    }
    assert!(applied <= SCENE_CONTENT_BURST, "{applied} accepted");
    assert!(dropped >= 8, "{dropped} dropped");
    // the budget of teleports and emotes is untouched
    let teleport = client_msg(client_message::Message::Teleport(teleport_request(
        0, "realm",
    )));
    assert_eq!(srv.dispatch(1, 0, &teleport, 0, 1200), Action::Applied);
}

/// a peer id taken by a new connection starts with no registrations
#[test]
fn a_new_connection_on_the_same_peer_id_holds_no_registrations() {
    let mut srv = observed_pair();
    assert!(srv.board.scene_content(1).get(WALK).is_some());
    srv.remove_peer_state(1);
    assert!(srv.board.scene_content(1).get(WALK).is_none());
}

/// a connection's registrations outlive its avatar: entering a World that checks admission
/// suspends the avatar, and the inputs after it name both a file registered before and one
/// registered while the check ran
#[tokio::test(start_paused = true)]
async fn registrations_are_kept_through_a_world_admission() {
    struct Gate;

    #[async_trait::async_trait]
    impl AvatarAuthority for Gate {
        fn is_public_realm(&self, realm: &str) -> bool {
            realm == "city"
        }

        async fn admit(&self, _: &str, _: &str, _: &str) -> AvatarAdmissionVerdict {
            AvatarAdmissionVerdict::Allowed(std::time::Duration::from_secs(10))
        }
    }

    let teleport = |realm| {
        client_msg(client_message::Message::Teleport(teleport_request(
            0, realm,
        )))
    };
    let mut srv = PulseServer::new().with_avatar_authority(Arc::new(Gate));
    authed(&mut srv, 1, "wallet-1");
    srv.dispatch(1, 0, &teleport("city"), 0, 1000);
    assert_eq!(
        srv.dispatch(1, 0, &registration(WALK, "walk"), 0, 1010),
        Action::Applied
    );

    srv.dispatch(1, 0, &teleport("world"), 0, 1100);
    assert!(srv.board.try_read(1).is_none(), "suspended for the check");
    assert_eq!(
        srv.dispatch(1, 0, &registration(JUMP, "jump"), 0, 1110),
        Action::Applied
    );

    for _ in 0..3 {
        if let Some(update) = srv.avatar_admissions.as_mut().unwrap().completed().await {
            srv.apply_avatar_update(update, 1200);
        }
    }
    for (at, index, content) in [(1300, WALK, "walk"), (1400, JUMP, "jump")] {
        srv.dispatch(1, 0, &input(Some(clip(index))), 0, at);
        let state = srv.board.try_read(1).expect("admitted");
        let held = state.scene_animation.clip.as_ref().expect("a clip");
        assert_eq!(&*held.content.content_hash, content);
    }
}

/// a teleport keeps the clip, and the observer is told its key before the state that names it
#[test]
fn a_teleport_keeps_the_clip_and_its_key_goes_first() {
    let mut srv = observed_pair();
    srv.dispatch(1, 0, &input(Some(clip(WALK))), 0, 1200);
    let teleport = client_msg(client_message::Message::Teleport(teleport_request(
        0, "realm",
    )));
    assert_eq!(srv.dispatch(1, 0, &teleport, 0, 1210), Action::Applied);
    let held = srv.board.try_read(1).unwrap().scene_animation.clone();
    assert_eq!(
        held.clip.as_ref().map(|c| &*c.content.content_hash),
        Some("walk")
    );
    let out = srv.simulate(1250);
    let key = out.iter().position(|m| {
        m.target == 0
            && matches!(
                &m.message.message,
                Some(server_message::Message::SceneContentKey(_))
            )
    });
    let teleported = out.iter().position(|m| {
        m.target == 0
            && matches!(&m.message.message, Some(server_message::Message::Teleported(t))
                if t.state.as_ref().is_some_and(|s| s.scene_animation.is_some()))
    });
    assert!(
        key.zip(teleported).is_some_and(|(key, state)| key < state),
        "key {key:?}, state {teleported:?}"
    );
}

/// a batch has no place for the change list, so a delta that lists a change is sent on its own to
/// an observer on batched deltas
#[test]
fn a_delta_with_a_clip_change_is_not_batched() {
    let mut srv = observed_pair();
    srv.peers.get_mut(&0).unwrap().features = FEATURE_SCENE_ANIMATION | FEATURE_DELTA_BATCH;
    srv.dispatch(1, 0, &input(Some(clip(WALK))), 0, 1200);
    let out = srv.simulate(1250);
    assert_eq!(sent_keys(&out), [(id(&srv, WALK), "walk".to_string())]);
    assert_eq!(
        sent_animation(&out),
        Some(Some(SceneAnimation {
            clip: Some(id(&srv, WALK)),
            ..clip(WALK)
        }))
    );
}
