//! Relays the engine's world password prompt (`ipfs::world_access`) to the HUD as a stream and
//! the HUD's answer back.

use std::{fmt, time::Duration};

use bevy::prelude::*;
use common::rpc::RpcStreamSender;
use common::structs::{StartupScenes, WorldPasswordPrompt, WorldPasswordPrompter};
use serde::{Deserialize, Serialize};
use system_api_types::{WorldAccessEvent, WorldPasswordRequest};
use tokio::sync::mpsc;

use crate::SystemApi;

const BRIDGE_WAIT: Duration = Duration::from_secs(30);

/// A password on its way to the engine. Its `Debug` hides it: system api events are logged.
#[derive(Clone, Serialize, Deserialize)]
pub struct WorldPassword(pub String);

impl fmt::Debug for WorldPassword {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WorldPassword(<redacted>)")
    }
}

#[derive(Resource)]
pub struct WorldPasswordPrompts {
    incoming: mpsc::UnboundedReceiver<WorldPasswordPrompt>,
    /// The prompt awaiting the HUD's answer. Only the latest realm change gets one: a new prompt
    /// gives up the one before it.
    pending: Option<WorldPasswordPrompt>,
    streams: Vec<RpcStreamSender<WorldAccessEvent>>,
}

pub fn install_prompter(app: &mut App) {
    let (sender, incoming) = mpsc::unbounded_channel();
    app.insert_resource(WorldPasswordPrompter(sender));
    app.insert_resource(WorldPasswordPrompts {
        incoming,
        pending: None,
        streams: Vec::new(),
    });
}

fn request(prompt: &WorldPasswordPrompt) -> WorldAccessEvent {
    WorldAccessEvent::PasswordRequest(WorldPasswordRequest {
        world: prompt.world.clone(),
        error: prompt.error.clone(),
    })
}

pub fn handle_world_access(
    mut prompts: ResMut<WorldPasswordPrompts>,
    mut events: EventReader<SystemApi>,
    scenes: Option<Res<StartupScenes>>,
    time: Res<Time<Real>>,
    mut waiting_since: Local<Option<Duration>>,
) {
    let prompts = &mut *prompts;
    prompts.streams.retain(|stream| !stream.is_closed());

    // Retire a withdrawn prompt before a new subscriber can see it.
    if prompts
        .pending
        .as_ref()
        .is_some_and(|prompt| !prompt.is_current())
    {
        prompts.pending = None;
        for stream in &prompts.streams {
            let _ = stream.send(WorldAccessEvent::Cancelled);
        }
    }

    for ev in events.read() {
        match ev {
            SystemApi::GetWorldAccessStream(stream) => {
                if let Some(prompt) = &prompts.pending {
                    let _ = stream.send(request(prompt));
                }
                prompts.streams.push(stream.clone());
            }
            SystemApi::SetWorldPassword(password) => match prompts.pending.take() {
                Some(prompt) => {
                    let _ = prompt
                        .answer
                        .send(password.as_ref().map(|password| password.0.clone()));
                }
                None => warn!("no world password prompt to answer"),
            },
            _ => (),
        }
    }

    while let Ok(prompt) = prompts.incoming.try_recv() {
        // A cancelled admission can already be in the queue. It cannot replace
        // the live request that the player is answering.
        if !prompt.is_current() {
            continue;
        }
        *waiting_since = None;
        if let Some(superseded) = prompts.pending.take() {
            let _ = superseded.answer.send(None);
        }
        for stream in &prompts.streams {
            let _ = stream.send(request(&prompt));
        }
        prompts.pending = Some(prompt);
    }

    // Web can sign in before the bridge scene has even downloaded. Its stream
    // replays the pending prompt. Bound only the wait for a subscriber, never
    // the player's time to answer. With no UI scene there is no one to ask.
    if prompts.pending.is_none() || !prompts.streams.is_empty() {
        *waiting_since = None;
        return;
    }
    let can_subscribe = scenes.is_some_and(|scenes| {
        scenes
            .scenes
            .iter()
            .any(|scene| scene.super_user && !scene.failed)
    });
    let since = waiting_since.get_or_insert(time.elapsed());
    if !can_subscribe || time.elapsed().saturating_sub(*since) >= BRIDGE_WAIT {
        if let Some(prompt) = prompts.pending.take() {
            let _ = prompt.answer.send(None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use common::structs::{StartupScene, StartupScenes};
    use tokio::sync::oneshot::{self, error::TryRecvError};

    fn app() -> App {
        let mut app = App::new();
        app.add_event::<SystemApi>()
            .init_resource::<Time<Real>>()
            .add_systems(Update, handle_world_access);
        install_prompter(&mut app);
        app
    }

    fn starting_bridge() -> App {
        let mut app = app();
        app.insert_resource(StartupScenes {
            scenes: vec![StartupScene {
                source: "bridge".to_owned(),
                super_user: true,
                preview: false,
                hot_reload: None,
                hash: None,
                failed: false,
                flagged: false,
            }],
        });
        app
    }

    fn send(app: &App, world: &str) -> oneshot::Receiver<Option<String>> {
        send_for(app, world, 1)
    }

    fn send_for(app: &App, world: &str, change_id: u64) -> oneshot::Receiver<Option<String>> {
        let (answer, reply) = oneshot::channel();
        let (_, latest) = tokio::sync::watch::channel(common::structs::IssuedRealmChange {
            id: 1,
            refusal: "superseded",
        });
        app.world()
            .resource::<WorldPasswordPrompter>()
            .0
            .send(WorldPasswordPrompt {
                change_id,
                latest,
                world: world.to_owned(),
                error: None,
                answer,
            })
            .unwrap();
        reply
    }

    #[test]
    fn a_cold_bridge_receives_the_waiting_prompt_and_the_player_can_take_their_time() {
        let mut app = starting_bridge();
        let mut reply = send(&app, "early.dcl.eth");
        app.update();
        assert_eq!(reply.try_recv(), Err(TryRecvError::Empty));
        let (stream, mut events) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetWorldAccessStream(stream));
        app.update();
        assert!(matches!(
            events.try_recv(),
            Ok(WorldAccessEvent::PasswordRequest(prompt)) if prompt.world == "early.dcl.eth"
        ));
        app.world_mut()
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_secs(180));
        app.update();
        assert_eq!(reply.try_recv(), Err(TryRecvError::Empty));
        assert!(events.try_recv().is_err());
        app.world_mut()
            .send_event(SystemApi::SetWorldPassword(None));
        app.update();
        assert_eq!(reply.try_recv(), Ok(None));
    }

    #[test]
    fn a_bridge_that_never_subscribes_cannot_hold_a_prompt_forever() {
        let mut app = starting_bridge();
        let mut reply = send(&app, "early.dcl.eth");
        app.update();
        assert_eq!(reply.try_recv(), Err(TryRecvError::Empty));
        app.world_mut()
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_secs(30));
        app.update();
        assert_eq!(reply.try_recv(), Ok(None));
    }

    #[test]
    fn no_system_scene_or_a_failed_one_refuses_immediately() {
        let mut failed = starting_bridge();
        failed.world_mut().resource_mut::<StartupScenes>().scenes[0].failed = true;
        for mut app in [app(), failed] {
            let mut reply = send(&app, "early.dcl.eth");
            app.update();
            assert_eq!(reply.try_recv(), Ok(None));
        }
    }

    #[test]
    fn a_withdrawn_prompt_is_never_replayed_to_a_late_subscriber() {
        let mut app = starting_bridge();
        let reply = send(&app, "early.dcl.eth");
        app.update();
        drop(reply);
        let (stream, mut events) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetWorldAccessStream(stream));
        app.update();
        assert!(events.try_recv().is_err());
    }

    #[test]
    fn a_cancelled_prompt_cannot_displace_the_current_one() {
        let mut app = app();
        let (stream, mut events) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetWorldAccessStream(stream));
        let mut current = send(&app, "current.dcl.eth");
        app.update();
        assert!(matches!(
            events.try_recv(),
            Ok(WorldAccessEvent::PasswordRequest(_))
        ));
        drop(send(&app, "cancelled.dcl.eth"));
        // The old worker hasn't polled its cancellation yet. Its receiver remains open.
        let mut late = send_for(&app, "late.dcl.eth", 0);
        app.update();
        assert_eq!(late.try_recv(), Err(TryRecvError::Closed));
        assert!(events.try_recv().is_err());
        app.world_mut()
            .send_event(SystemApi::SetWorldPassword(Some(WorldPassword(
                "fixture".to_owned(),
            ))));
        app.update();
        assert_eq!(current.try_recv(), Ok(Some("fixture".to_owned())));
    }
}
