//! The loading screen's tips from the `alfa-audience-loading-screen-tips` rollout flag: which tips
//! new and returning players see, by tip key. The HUD draws the tips and keeps its own lists for
//! when the flag lists none.
//!
//! The flag counts when its variant is named `tips` and carries a JSON payload, whether or not the
//! flag or the variant is enabled, as the other client reads it.

use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use common::{
    feature_flags::{FeatureFlags, FlagVariant, FlagsSource},
    rpc::RpcResultSender,
};
use console::{AddDebugSection, DebugSection, DoAddConsoleCommand};
use serde::Deserialize;
use system_bridge::{LoadingTipAudiences, SystemApi};

const AUDIENCE_TIPS: &str = "alfa-audience-loading-screen-tips";
const VARIANT: &str = "tips";

pub struct LoadingTipsPlugin;

impl Plugin for LoadingTipsPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<WaitingForFlags>()
            .add_systems(Update, answer_loading_tips);
        app.add_console_command::<LoadingTipsCommand, _>(loading_tips_command)
            .add_debug_section(DebugSection {
                title: "Loading tips",
                query: "/loading_tips",
                fields: &[
                    ("Feature flags", "flags"),
                    ("Flag's tips for new players", "newUsers"),
                    ("Flag's tips for returning players", "returningUsers"),
                ],
                actions: &[],
                inputs: &[],
            });
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    #[serde(default)]
    new_users: Option<Audience>,
    #[serde(default)]
    returning_users: Option<Audience>,
}

#[derive(Deserialize)]
struct Audience {
    #[serde(default)]
    displayed: Option<Vec<String>>,
}

/// The tips a flag variant lists, or None when it is not the `tips` variant with a readable JSON
/// payload.
fn audiences(variant: Option<&FlagVariant>) -> Option<LoadingTipAudiences> {
    let payload = variant.filter(|v| v.name == VARIANT)?.payload.as_ref()?;
    if !payload.kind.eq_ignore_ascii_case("json") || payload.value.is_empty() {
        return None;
    }
    let payload: Payload = serde_json::from_str(&payload.value).ok()?;
    let keys = |audience: Option<Audience>| {
        audience
            .and_then(|audience| audience.displayed)
            .unwrap_or_default()
    };
    Some(LoadingTipAudiences {
        new_users: keys(payload.new_users),
        returning_users: keys(payload.returning_users),
    })
}

/// The system scene's requests that came in while the feature flags were still being read.
#[derive(Resource, Default)]
struct WaitingForFlags(Vec<RpcResultSender<Option<LoadingTipAudiences>>>);

/// Answers the system scene once the feature flags have settled.
fn answer_loading_tips(
    mut requests: EventReader<SystemApi>,
    flags: Res<FeatureFlags>,
    mut waiting: ResMut<WaitingForFlags>,
) {
    for request in requests.read() {
        if let SystemApi::GetLoadingTips(sender) = request {
            waiting.0.push(sender.clone());
        }
    }
    if waiting.0.is_empty() || flags.source() == FlagsSource::Pending {
        return;
    }
    let tips = audiences(flags.variant(AUDIENCE_TIPS).as_ref());
    for sender in waiting.0.drain(..) {
        sender.send(tips.clone());
    }
}

/// Read which loading screen tips the feature flags list.
#[derive(clap::Parser, ConsoleCommand)]
#[command(name = "/loading_tips")]
struct LoadingTipsCommand;

fn loading_tips_command(mut cmd: ConsoleCommand<LoadingTipsCommand>, flags: Res<FeatureFlags>) {
    let Some(Ok(_)) = cmd.take() else {
        return;
    };
    let tips = audiences(flags.variant(AUDIENCE_TIPS).as_ref());
    cmd.reply_ok(
        serde_json::json!({
            "flags": flags.source().as_str(),
            "newUsers": tips.as_ref().map(|tips| &tips.new_users),
            "returningUsers": tips.as_ref().map(|tips| &tips.returning_users),
            "unavailable": {
                "": "the flag lists no tips (not read yet, off, or no `tips` variant with a JSON payload): the HUD shows its built-in tips",
            },
        })
        .to_string(),
    );
}

#[cfg(test)]
mod tests {
    use common::feature_flags::FlagPayload;

    use super::*;

    fn variant(name: &str, enabled: bool, kind: &str, value: &str) -> FlagVariant {
        FlagVariant {
            name: name.to_owned(),
            enabled,
            payload: Some(FlagPayload {
                kind: kind.to_owned(),
                value: value.to_owned(),
            }),
        }
    }

    const LIVE: &str = r#"{
        "newUsers": { "displayed": ["say_hi", "live_now", "add_friends", "make_move"] },
        "returningUsers": { "displayed": ["take_shot", "hang_out", "your_people", "earn_badges", "live_now"] }
    }"#;

    #[test]
    fn reads_both_audiences_in_their_order() {
        let tips = audiences(Some(&variant("tips", true, "json", LIVE))).unwrap();
        assert_eq!(
            tips.new_users,
            ["say_hi", "live_now", "add_friends", "make_move"]
        );
        assert_eq!(
            tips.returning_users,
            [
                "take_shot",
                "hang_out",
                "your_people",
                "earn_badges",
                "live_now"
            ]
        );
    }

    #[test]
    fn counts_a_disabled_variant_and_any_case_of_json() {
        assert!(audiences(Some(&variant("tips", false, "JSON", LIVE))).is_some());
    }

    #[test]
    fn an_audience_left_out_is_empty() {
        let tips = audiences(Some(&variant(
            "tips",
            true,
            "json",
            r#"{ "returningUsers": { "displayed": ["hang_out"] }, "other": 1 }"#,
        )))
        .unwrap();
        assert!(tips.new_users.is_empty());
        assert_eq!(tips.returning_users, ["hang_out"]);
    }

    #[test]
    fn refuses_another_variant_or_an_unreadable_payload() {
        assert_eq!(audiences(None), None);
        assert_eq!(audiences(Some(&variant("main", true, "json", LIVE))), None);
        assert_eq!(
            audiences(Some(&variant("tips", true, "string", LIVE))),
            None
        );
        assert_eq!(audiences(Some(&variant("tips", true, "json", ""))), None);
        assert_eq!(audiences(Some(&variant("tips", true, "json", "{"))), None);
        assert_eq!(
            audiences(Some(&variant(
                "tips",
                true,
                "json",
                r#"{ "newUsers": { "displayed": [1] } }"#
            ))),
            None
        );
        let mut no_payload = variant("tips", true, "json", LIVE);
        no_payload.payload = None;
        assert_eq!(audiences(Some(&no_payload)), None);
    }

    /// The flags as they are once read, here forced off with `ff` `-*` (it reads nothing).
    fn settled_flags() -> FeatureFlags {
        let mut app = App::new();
        app.init_resource::<common::structs::AppConfig>()
            .add_plugins(common::feature_flags::FeatureFlagsPlugin {
                overrides: Some("-*".to_owned()),
            });
        app.update();
        app.world_mut().remove_resource::<FeatureFlags>().unwrap()
    }

    fn ask(app: &mut App) -> common::rpc::RpcResultReceiver<Option<LoadingTipAudiences>> {
        let (sender, answer) = RpcResultSender::channel();
        app.world_mut()
            .send_event(SystemApi::GetLoadingTips(sender));
        answer
    }

    #[test]
    fn a_request_waits_for_the_flags_and_is_answered_once() {
        let mut app = App::new();
        app.add_event::<SystemApi>()
            .insert_resource(FeatureFlags::default())
            .init_resource::<WaitingForFlags>()
            .add_systems(Update, answer_loading_tips);
        assert_eq!(
            app.world().resource::<FeatureFlags>().source(),
            FlagsSource::Pending
        );
        let mut early = ask(&mut app);
        app.update();
        app.update();
        assert!(early.try_recv().is_err());
        assert_eq!(app.world().resource::<WaitingForFlags>().0.len(), 1);

        // the flags settle: the waiting request is answered, and nothing is left waiting
        let flags = settled_flags();
        assert_eq!(flags.source(), FlagsSource::Ignored);
        app.world_mut().insert_resource(flags);
        app.update();
        assert_eq!(early.try_recv().ok(), Some(None));
        assert!(app.world().resource::<WaitingForFlags>().0.is_empty());

        // once settled, a request is answered on the frame it comes in
        let mut late = ask(&mut app);
        app.update();
        assert_eq!(late.try_recv().ok(), Some(None));
    }

    #[test]
    fn the_flag_is_read() {
        assert!(common::feature_flags::FLAGS.contains(&AUDIENCE_TIPS));
    }
}
