//! Relays the engine's world password prompt (`ipfs::world_access`) to the HUD as a stream and
//! the HUD's answer back.

use std::fmt;

use bevy::prelude::*;
use common::rpc::RpcStreamSender;
use common::structs::{WorldPasswordPrompt, WorldPasswordPrompter};
use serde::{Deserialize, Serialize};
use system_api_types::{WorldAccessEvent, WorldPasswordRequest};
use tokio::sync::{mpsc, oneshot};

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
    /// The answered prompt's check: the HUD keeps the prompt until it ends, by a re-ask with the
    /// reason or, without one, by `Cancelled`.
    checking: Option<oneshot::Receiver<()>>,
    streams: Vec<RpcStreamSender<WorldAccessEvent>>,
}

pub fn install_prompter(app: &mut App) {
    let (sender, incoming) = mpsc::unbounded_channel();
    app.insert_resource(WorldPasswordPrompter(sender));
    app.insert_resource(WorldPasswordPrompts {
        incoming,
        pending: None,
        checking: None,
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
) {
    let prompts = &mut *prompts;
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
                    let answered = prompt
                        .answer
                        .send(password.as_ref().map(|password| password.0.clone()));
                    if answered.is_err() {
                        // its realm change ended as the answer came: the HUD's prompt goes
                        for stream in &prompts.streams {
                            let _ = stream.send(WorldAccessEvent::Cancelled);
                        }
                    } else if password.is_some() {
                        prompts.checking = Some(prompt.checked);
                    }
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
        for stream in &prompts.streams {
            let _ = stream.send(WorldAccessEvent::Cancelled);
        }
    }

    // The answer's check is over. Seen before the re-ask is looked for: a refusal's re-ask is sent
    // before its check closes, so it is found below and keeps the prompt.
    let mut settled = prompts.checking.as_mut().is_some_and(|checked| {
        matches!(
            checked.try_recv(),
            Err(oneshot::error::TryRecvError::Closed) | Ok(())
        )
    });

    while let Ok(prompt) = prompts.incoming.try_recv() {
        // A password prompt without a recipient refuses the travel.
        if prompts.streams.is_empty() {
            let _ = prompt.answer.send(None);
            continue;
        }
        prompts.checking = None;
        settled = false;
        if let Some(superseded) = prompts.pending.take() {
            let _ = superseded.answer.send(None);
        }
        for stream in &prompts.streams {
            let _ = stream.send(request(&prompt));
        }
        prompts.pending = Some(prompt);
    }

    // accepted, or the realm change is over: the HUD's prompt goes
    if settled {
        prompts.checking = None;
        for stream in &prompts.streams {
            let _ = stream.send(WorldAccessEvent::Cancelled);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(
        app: &mut App,
    ) -> (
        oneshot::Receiver<Option<String>>,
        oneshot::Sender<()>,
        common::rpc::RpcStreamReceiver<WorldAccessEvent>,
    ) {
        let (stream, mut received) = RpcStreamSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetWorldAccessStream(stream));
        app.update();
        let (answer, asked) = oneshot::channel();
        let (check, checked) = oneshot::channel();
        let prompter = app.world().resource::<WorldPasswordPrompter>();
        prompter
            .0
            .send(WorldPasswordPrompt {
                world: "club.dcl.eth".to_owned(),
                error: None,
                answer,
                checked,
            })
            .unwrap();
        app.update();
        assert!(matches!(
            received.try_recv(),
            Ok(WorldAccessEvent::PasswordRequest(_))
        ));
        (asked, check, received)
    }

    fn answered(
        app: &mut App,
        password: Option<&str>,
    ) -> (
        oneshot::Receiver<Option<String>>,
        oneshot::Sender<()>,
        common::rpc::RpcStreamReceiver<WorldAccessEvent>,
    ) {
        let prompt = ask(app);
        app.world_mut().send_event(SystemApi::SetWorldPassword(
            password.map(|p| WorldPassword(p.to_owned())),
        ));
        app.update();
        prompt
    }

    fn app() -> App {
        let mut app = App::new();
        app.add_event::<SystemApi>()
            .add_systems(Update, handle_world_access);
        install_prompter(&mut app);
        app
    }

    #[test]
    fn an_accepted_answer_withdraws_the_prompt_once_its_check_ends() {
        let mut app = app();
        let (mut answered, check, mut received) = answered(&mut app, Some("open-sesame"));
        assert_eq!(answered.try_recv(), Ok(Some("open-sesame".to_owned())));
        app.update();
        assert!(
            received.try_recv().is_err(),
            "still checking: the HUD keeps it"
        );
        drop(check);
        app.update();
        assert!(matches!(
            received.try_recv(),
            Ok(WorldAccessEvent::Cancelled)
        ));
        app.update();
        assert!(received.try_recv().is_err(), "withdrawn once");
    }

    #[test]
    fn a_refused_answer_re_asks_without_withdrawing_the_prompt() {
        let mut app = app();
        let (_answered, check, mut received) = answered(&mut app, Some("wrong"));
        // the asker sends the re-ask, then lets the check go, both before the next update
        let (answer, _reasked) = tokio::sync::oneshot::channel();
        let (_next_check, checked) = tokio::sync::oneshot::channel();
        let prompter = app.world().resource::<WorldPasswordPrompter>().clone();
        let _ = prompter.0.send(WorldPasswordPrompt {
            world: "club.dcl.eth".to_owned(),
            error: Some("Incorrect password".to_owned()),
            answer,
            checked,
        });
        drop(check);
        app.update();
        match received.try_recv() {
            Ok(WorldAccessEvent::PasswordRequest(request)) => {
                assert_eq!(request.error.as_deref(), Some("Incorrect password"))
            }
            other => panic!("expected the re-ask, got {other:?}"),
        }
        app.update();
        assert!(
            received.try_recv().is_err(),
            "no withdrawal after the re-ask"
        );
    }

    #[test]
    fn giving_up_starts_no_check() {
        let mut app = app();
        let (mut answered, check, mut received) = answered(&mut app, None);
        assert_eq!(answered.try_recv(), Ok(None));
        drop(check);
        app.update();
        assert!(received.try_recv().is_err(), "nothing was being checked");
    }

    #[test]
    fn an_answer_to_a_prompt_whose_realm_change_just_ended_withdraws_it() {
        let mut app = app();
        let (asked, _check, mut received) = ask(&mut app);
        // the asker is gone, and the answer arrives in the same update that would have noticed
        drop(asked);
        app.world_mut()
            .send_event(SystemApi::SetWorldPassword(Some(WorldPassword(
                "x".to_owned(),
            ))));
        app.update();
        assert!(matches!(
            received.try_recv(),
            Ok(WorldAccessEvent::Cancelled)
        ));
        app.update();
        assert!(received.try_recv().is_err(), "withdrawn once");
    }
}
