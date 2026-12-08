//! `/own_emote`: have the local player own any emote, for checking how emotes look in the
//! Backpack, in its preview and on the emote wheel. The HUD lists these emotes with the player's
//! own and keeps their wheel slots to this client, so the profile never names them. Playing one
//! sends no emote start or stop to other players (`animate::broadcast_emote`) and no event to a
//! scene's `playerExpression` subscription; the movement packet still says the player is
//! emoting, without naming the emote. A preview-mode command, registered with the other avatar
//! debug tools (`debug_avatars`).

use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use collectibles::{CollectibleError, CollectibleManager, Emote, EmoteUrn};
use common::structs::PrimaryUser;
use console::{AddDebugSection, DebugInput, DebugInputKind, DebugSection, DoAddConsoleCommand};
use serde_json::json;

use crate::AvatarShape;

pub(super) struct DebugOwnEmotePlugin;

impl Plugin for DebugOwnEmotePlugin {
    fn build(&self, app: &mut App) {
        app.add_preview_console_command::<OwnEmoteCommand, _>(own_emote_command)
            .add_debug_section(DebugSection {
                title: "Own any emote",
                query: "/own_emote",
                fields: &[("Owned emotes", "emotes"), ("State", "status")],
                actions: &[("Give the owned emotes up", "/own_emote clear")],
                inputs: &[DebugInput {
                    label: "Emote URNs (comma-separated)",
                    field: "",
                    command: "/own_emote {value}",
                    kind: DebugInputKind::Text,
                }],
            });
    }
}

/// Own emotes (`/own_emote <urn>[,<urn>...]`), give them all up (`/own_emote clear`) or report
/// them (`/own_emote`).
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/own_emote")]
struct OwnEmoteCommand {
    #[arg(value_delimiter = ',')]
    urns: Vec<String>,
}

/// The emotes `/own_emote` gave the local player, newest first, kept on the player. Their starts
/// and stops are sent to nobody.
#[derive(Component, Default, Debug)]
pub(crate) struct DebugOwnedEmotes(Vec<EmoteUrn>);

impl DebugOwnedEmotes {
    pub(crate) fn contains(&self, urn: &EmoteUrn) -> bool {
        self.0.contains(urn)
    }
}

/// `urns` go in front, in the order given; one already owned moves to its new place.
fn own(owned: &mut Vec<EmoteUrn>, urns: &[EmoteUrn]) {
    owned.retain(|urn| !urns.contains(urn));
    owned.splice(0..0, urns.iter().cloned());
}

/// The distinct emotes named, without their token ids, or the arguments that name none. A bare
/// name is refused: it names a base emote, which every player owns.
fn parse_urns(urns: Vec<String>) -> Result<Vec<EmoteUrn>, Vec<String>> {
    let mut parsed: Vec<EmoteUrn> = Vec::new();
    let mut invalid = Vec::new();
    for urn in urns.into_iter().map(|urn| urn.trim().to_owned()) {
        if urn.is_empty() {
            continue;
        }
        match EmoteUrn::new_quiet(&urn) {
            Ok(emote) if urn.contains(':') => {
                if !parsed.contains(&emote) {
                    parsed.push(emote);
                }
            }
            _ => invalid.push(urn),
        }
    }
    if invalid.is_empty() {
        Ok(parsed)
    } else {
        Err(invalid)
    }
}

fn own_emote_command(
    mut cmd: ConsoleCommand<OwnEmoteCommand>,
    mut commands: Commands,
    mut players: Query<(Entity, &AvatarShape, Option<&mut DebugOwnedEmotes>), With<PrimaryUser>>,
    mut emotes: CollectibleManager<Emote>,
) {
    let Some(Ok(args)) = cmd.take() else { return };
    let Ok((entity, shape, mut owned)) = players.single_mut() else {
        cmd.reply_failed("local player unavailable");
        return;
    };
    let mut current = owned
        .as_ref()
        .map(|owned| owned.0.clone())
        .unwrap_or_default();
    if args.urns.len() == 1 && args.urns[0] == "clear" {
        if owned.is_some() {
            commands.entity(entity).remove::<DebugOwnedEmotes>();
        }
        current.clear();
    } else if !args.urns.is_empty() {
        let urns = match parse_urns(args.urns) {
            Ok(urns) => urns,
            Err(invalid) => {
                cmd.reply_failed(format!("not emote urns: {}", invalid.join(", ")));
                return;
            }
        };
        own(&mut current, &urns);
        match owned.as_mut() {
            Some(owned) => owned.0.clone_from(&current),
            None => {
                commands
                    .entity(entity)
                    .insert(DebugOwnedEmotes(current.clone()));
            }
        }
    }
    let body = crate::requested_body(&shape.0);
    let states: Vec<_> = current
        .iter()
        .map(|urn| (urn.as_str(), emote_state(&mut emotes, urn, body.as_str())))
        .collect();
    let status = states
        .iter()
        .map(|(urn, state)| format!("{urn}: {state}"))
        .collect::<Vec<_>>()
        .join("; ");
    cmd.reply_ok(
        json!({
            "emotes": states.iter().map(|(urn, _)| *urn).collect::<Vec<_>>().join(","),
            "status": status,
            "states": states.iter().map(|(urn, state)| json!({"urn": urn, "state": state})).collect::<Vec<_>>(),
        })
        .to_string(),
    );
}

/// Where an owned emote stands for the player's body: found, or why it cannot play.
fn emote_state(emotes: &mut CollectibleManager<Emote>, urn: &EmoteUrn, body: &str) -> &'static str {
    match emotes.get_representation(urn, body) {
        Ok(_) => "found",
        Err(CollectibleError::Loading) => "loading",
        Err(CollectibleError::Missing) => "not found",
        Err(CollectibleError::NoRepresentation) => "no representation for this body",
        Err(CollectibleError::Failed { .. }) => "failed to load",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DANCE: &str =
        "urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000001:0";
    const SPIN: &str =
        "urn:decentraland:matic:collections-v2:0x0000000000000000000000000000000000000002:0";

    fn urns(urns: &[&str]) -> Vec<EmoteUrn> {
        urns.iter().map(|urn| EmoteUrn::new(urn).unwrap()).collect()
    }

    fn strings(urns: &[&str]) -> Vec<String> {
        urns.iter().map(|urn| urn.to_string()).collect()
    }

    #[test]
    fn newest_owned_emotes_lead_and_are_listed_once() {
        let mut owned = urns(&[DANCE]);
        own(&mut owned, &urns(&[SPIN]));
        assert_eq!(owned, urns(&[SPIN, DANCE]));
        own(&mut owned, &urns(&[DANCE]));
        assert_eq!(owned, urns(&[DANCE, SPIN]));
    }

    #[test]
    fn an_emote_is_owned_whatever_token_names_it() {
        let token = format!("{DANCE}:123");
        assert_eq!(
            parse_urns(strings(&[token.as_str(), " ", DANCE])),
            Ok(urns(&[DANCE]))
        );
        let owned = DebugOwnedEmotes(urns(&[DANCE]));
        assert!(owned.contains(&EmoteUrn::new(&token).unwrap()));
        assert!(!owned.contains(&EmoteUrn::new(SPIN).unwrap()));
    }

    #[test]
    fn only_emote_urns_are_accepted() {
        assert_eq!(
            parse_urns(strings(&[DANCE, "not:an:urn", "wave"])),
            Err(strings(&["not:an:urn", "wave"]))
        );
    }
}
