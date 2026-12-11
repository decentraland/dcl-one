//! Relays the engine's world password prompt (`ipfs::world_access`) to the HUD as a stream and
//! the HUD's answer back, and a refused world entry so the HUD can offer somewhere else to go.

use std::{fmt, time::Duration};

use bevy::prelude::*;
use common::rpc::RpcStreamSender;
use common::structs::{WorldEntryRefused, WorldHold, WorldPasswordPrompt, WorldPasswordPrompter};
use serde::{Deserialize, Serialize};
use system_api_types::{WorldAccessEvent, WorldEntryDenial, WorldPasswordRequest};
use tokio::sync::mpsc;

use crate::SystemApi;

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
    /// A boot prompt can precede the HUD subscription, but some clients never open a bridge.
    waiting_for_hud_until: Option<Duration>,
    /// The latest refusal while the world is still held, for a HUD that subscribes after it.
    denied: Option<WorldAccessEvent>,
    streams: Vec<RpcStreamSender<WorldAccessEvent>>,
}

pub fn install_prompter(app: &mut App) {
    let (sender, incoming) = mpsc::unbounded_channel();
    app.insert_resource(WorldPasswordPrompter(sender));
    app.insert_resource(WorldPasswordPrompts {
        incoming,
        pending: None,
        waiting_for_hud_until: None,
        denied: None,
        streams: Vec::new(),
    });
}

fn request(prompt: &WorldPasswordPrompt) -> WorldAccessEvent {
    WorldAccessEvent::PasswordRequest(WorldPasswordRequest {
        world: prompt.world.clone(),
        error: prompt.error.clone(),
        link: prompt.link,
    })
}

pub fn handle_world_access(
    mut prompts: ResMut<WorldPasswordPrompts>,
    mut events: EventReader<SystemApi>,
    mut refused: EventReader<WorldEntryRefused>,
    hold: Option<Res<WorldHold>>,
    clock: Res<Time<Real>>,
) {
    let prompts = &mut *prompts;
    let now = clock.elapsed();
    // entered somewhere: nothing is left to refuse, nor to replay to a HUD subscribing now
    if hold.is_none() {
        prompts.denied = None;
    }
    for ev in events.read() {
        match ev {
            SystemApi::GetWorldAccessStream(stream) => {
                prompts.waiting_for_hud_until = None;
                if let Some(prompt) = &prompts.pending {
                    let _ = stream.send(request(prompt));
                } else if let Some(denied) = &prompts.denied {
                    let _ = stream.send(denied.clone());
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

    prompts.streams.retain(|stream| !stream.is_closed());

    // the prompt's realm change is over (superseded, or the player left): nothing to answer
    if prompts
        .pending
        .as_ref()
        .is_some_and(|prompt| prompt.answer.is_closed())
    {
        prompts.pending = None;
        prompts.waiting_for_hud_until = None;
        for stream in &prompts.streams {
            let _ = stream.send(WorldAccessEvent::Cancelled);
        }
    }

    if prompts
        .waiting_for_hud_until
        .is_some_and(|deadline| now >= deadline)
    {
        prompts.waiting_for_hud_until = None;
        if let Some(prompt) = prompts.pending.take() {
            let _ = prompt.answer.send(None);
        }
    }
    while let Ok(prompt) = prompts.incoming.try_recv() {
        // nothing to show it: the world can't be entered rather than hang. A link's prompt waits
        // for the HUD instead, which subscribes after the sign-in it was asked for.
        if prompts.streams.is_empty() && !prompt.link {
            let _ = prompt.answer.send(None);
            continue;
        }
        prompts.denied = None;
        if let Some(superseded) = prompts.pending.take() {
            let _ = superseded.answer.send(None);
        }
        for stream in &prompts.streams {
            let _ = stream.send(request(&prompt));
        }
        prompts.waiting_for_hud_until = prompts
            .streams
            .is_empty()
            .then(|| now + Duration::from_secs(30));
        prompts.pending = Some(prompt);
    }

    for refusal in refused.read() {
        let denial = WorldAccessEvent::Denied(WorldEntryDenial {
            world: refusal.world.clone(),
            reason: refusal.reason.clone(),
            invite_only: refusal.invite_only,
            link: refusal.link,
        });
        for stream in &prompts.streams {
            let _ = stream.send(denial.clone());
        }
        if hold.is_some() {
            prompts.denied = Some(denial);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_world_entry_reaches_every_stream_as_a_denial() {
        let mut app = App::new();
        app.add_event::<WorldEntryRefused>()
            .add_event::<SystemApi>()
            .init_resource::<Time<Real>>()
            .add_systems(Update, handle_world_access);
        install_prompter(&mut app);
        let (stream, mut received) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetWorldAccessStream(stream));
        app.update();
        app.world_mut().send_event(WorldEntryRefused {
            world: "club.dcl.eth".to_owned(),
            reason: "you are not on this world's access list".to_owned(),
            invite_only: true,
            link: true,
        });
        app.update();
        match received.try_recv() {
            Ok(WorldAccessEvent::Denied(denial)) => assert_eq!(
                denial,
                WorldEntryDenial {
                    world: "club.dcl.eth".to_owned(),
                    reason: "you are not on this world's access list".to_owned(),
                    invite_only: true,
                    link: true,
                }
            ),
            other => panic!("expected a denial, got {other:?}"),
        }
        app.update();
        assert!(received.try_recv().is_err(), "reported once");
    }

    #[test]
    fn a_links_prompt_waits_for_the_hud_and_any_other_is_refused_without_one() {
        let mut app = App::new();
        app.add_event::<WorldEntryRefused>()
            .add_event::<SystemApi>()
            .init_resource::<Time<Real>>()
            .add_systems(Update, handle_world_access);
        install_prompter(&mut app);
        let prompter = app.world().resource::<WorldPasswordPrompter>().clone();
        let ask = |link: bool| {
            let (answer, answered) = tokio::sync::oneshot::channel();
            let _ = prompter.0.send(WorldPasswordPrompt {
                world: "club.dcl.eth".to_owned(),
                error: None,
                link,
                answer,
            });
            answered
        };
        let mut other = ask(false);
        app.update();
        assert_eq!(other.try_recv(), Ok(None), "no HUD: refused");
        let mut link = ask(true);
        app.update();
        assert!(link.try_recv().is_err(), "a link's prompt waits");
        // A subscription already queued for the deadline update belongs to the waiting prompt.
        app.world_mut()
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_secs(30));
        let (stream, mut received) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetWorldAccessStream(stream));
        app.update();
        assert!(matches!(
            received.try_recv(),
            Ok(WorldAccessEvent::PasswordRequest(WorldPasswordRequest {
                link: true,
                ..
            }))
        ));
    }

    #[test]
    fn a_link_prompt_expires_if_no_hud_subscribes() {
        let mut app = App::new();
        app.add_event::<WorldEntryRefused>()
            .add_event::<SystemApi>()
            .init_resource::<Time<Real>>()
            .add_systems(Update, handle_world_access);
        install_prompter(&mut app);
        let (answer, mut answered) = tokio::sync::oneshot::channel();
        app.world()
            .resource::<WorldPasswordPrompter>()
            .0
            .send(WorldPasswordPrompt {
                world: "club.dcl.eth".to_owned(),
                error: None,
                link: true,
                answer,
            })
            .unwrap();
        app.update();
        assert_eq!(
            answered.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        );
        app.world_mut()
            .resource_mut::<Time<Real>>()
            .advance_by(Duration::from_secs(30));
        app.update();
        assert_eq!(answered.try_recv(), Ok(None));
    }

    #[test]
    fn a_refusal_while_held_reaches_a_hud_that_subscribes_later_until_the_hold_ends() {
        let mut app = App::new();
        app.add_event::<WorldEntryRefused>()
            .add_event::<SystemApi>()
            .init_resource::<Time<Real>>()
            .insert_resource(WorldHold)
            .add_systems(Update, handle_world_access);
        install_prompter(&mut app);
        app.world_mut().send_event(WorldEntryRefused {
            world: "club.dcl.eth".to_owned(),
            reason: "not listed".to_owned(),
            invite_only: true,
            link: true,
        });
        app.update();
        let subscribe = |app: &mut App| {
            let (stream, received) = RpcStreamSender::channel();
            app.world_mut()
                .send_event(SystemApi::GetWorldAccessStream(stream));
            app.update();
            received
        };
        let mut late = subscribe(&mut app);
        assert!(matches!(late.try_recv(), Ok(WorldAccessEvent::Denied(_))));
        app.world_mut().remove_resource::<WorldHold>();
        // the HUD subscribes in the very update that finds the hold gone
        let mut after = subscribe(&mut app);
        assert!(
            after.try_recv().is_err(),
            "entered elsewhere: nothing to replay"
        );
    }
}
