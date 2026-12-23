//! Console commands end-to-end tests and agents drive the client with
//! (docs/guidelines/running.md, "Test commands"):
//!
//! - [`AutomationPlugin`]: `/press_key`, `/click_at` and `/drag_at`, which feed the engine the
//!   same input events the window would send, so both the world and the CEF HUD (which gets every
//!   key and every unlocked-cursor mouse event, react_hud_cef.rs) see them. On the web the browser,
//!   not the engine, delivers input, so `library/explorer-core/lib/hudAutomation.ts` answers these
//!   commands in the page.
//! - [`pointer`], in the same plugin: `/hover_entity` and `/click_entity`, which hover and click
//!   a scene entity by id through the pointer pipeline, on native and web alike.
//! - [`remote`]: the loopback server that runs any console command from outside the process, for
//!   callers holding the run's token, started by [`AutomationOptions`] (`--automation-token`).
//!
//! `/world_state` is `world_state.rs`, which the headless client has too. [`AutomationPlugin`]
//! runs on every target; [`remote`] is native only (lib.rs).

use bevy::prelude::*;
use bevy_console::ConsoleCommand;
use console::DoAddConsoleCommand;
use system_api_types::launch_options::help_heading::AUTOMATION;

/// The native flags of the loopback console server (`remote`), under the `AUTOMATION` help
/// heading: the server starts only when a token is given. The headless client takes them too.
#[derive(clap::Args, Default, Clone, Debug, PartialEq)]
pub struct AutomationOptions {
    /// The token every call to the server must carry; the server starts only with one. Absent =
    /// the `DCL_AUTOMATION_TOKEN` environment variable
    #[arg(long, value_name = "token", help_heading = AUTOMATION)]
    pub automation_token: Option<String>,

    /// The port the server listens on, on 127.0.0.1; with a token only. Absent = the
    /// `DCL_AUTOMATION_PORT` environment variable, else 15702
    #[arg(long, value_name = "port", help_heading = AUTOMATION)]
    pub automation_port: Option<u16>,
}

#[cfg(feature = "remote")]
impl AutomationOptions {
    const TOKEN_ENV: &'static str = "DCL_AUTOMATION_TOKEN";
    const PORT_ENV: &'static str = "DCL_AUTOMATION_PORT";

    /// The server these options ask for, if they do.
    pub fn server(&self) -> Option<remote::ConsoleServerPlugin> {
        self.server_from(
            std::env::var(Self::TOKEN_ENV).ok(),
            std::env::var(Self::PORT_ENV).ok(),
        )
    }

    /// The flags, else the environment's values: a server needs a non-empty token.
    fn server_from(
        &self,
        env_token: Option<String>,
        env_port: Option<String>,
    ) -> Option<remote::ConsoleServerPlugin> {
        let token = self
            .automation_token
            .clone()
            .or(env_token)
            .filter(|token| !token.is_empty());
        let Some(token) = token else {
            if self.automation_port.is_some() {
                warn!(
                    "--automation-port has no effect without --automation-token: no console server"
                );
            }
            return None;
        };
        let port = self
            .automation_port
            .or_else(|| {
                let port = env_port?;
                port.parse()
                    .inspect_err(|_| {
                        warn!(
                            "{} `{port}` is not a port number: using the default",
                            Self::PORT_ENV
                        )
                    })
                    .ok()
            })
            .unwrap_or(bevy::remote::http::DEFAULT_PORT);
        Some(remote::ConsoleServerPlugin { port, token })
    }
}

/// `/press_key`, `/click_at`, `/drag_at`, `/hover_entity` and `/click_entity`, in every build.
pub struct AutomationPlugin;

impl Plugin for AutomationPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<input::InputScript>()
            .add_console_command::<input::PressKeyCommand, _>(input::press_key_cmd)
            .add_console_command::<input::ClickAtCommand, _>(input::click_at_cmd)
            .add_console_command::<input::DragAtCommand, _>(input::drag_at_cmd)
            .add_systems(
                PreUpdate,
                input::play_input_script.before(bevy::input::InputSystem),
            );
        app.add_plugins(pointer::AutomationPointerPlugin);
    }
}

pub(crate) mod pointer;

pub(crate) mod input {
    use std::collections::VecDeque;

    use super::*;
    use bevy::input::{
        keyboard::{Key, KeyboardInput},
        mouse::{MouseButtonInput, MouseMotion},
        ButtonState,
    };
    use bevy::window::PrimaryWindow;
    use common::rpc::RpcResultSender;
    use console::{
        reply::{self, Screen},
        PendingConsoleResponses,
    };

    /// Input queued by `/press_key`, `/click_at`, `/drag_at`, `/click_entity` and the standalone's
    /// `/hud_fill`, one step a frame so each lands as a frame of its own, the way a person's key or
    /// click would. Steps are numbered from 1 in the order they are queued; [`Self::played`] counts
    /// the steps played so far, so a caller can tell when its step has landed.
    #[derive(Resource, Default)]
    pub struct InputScript {
        steps: VecDeque<Step>,
        queued: u64,
        played: u64,
        /// the number of the latest `/drag_at`'s last step, its reply
        drag_end: u64,
        /// the standalone's `/hud_click` or `/hud_fill` that still owes its click or its typing
        hud_holder: Option<&'static str>,
    }

    impl InputScript {
        /// Queue a step after those already queued, and return its number: the step has been
        /// played once [`Self::played`] reaches it.
        pub(crate) fn push(&mut self, step: Step) -> u64 {
            self.steps.push_back(step);
            self.queued += 1;
            self.queued
        }

        /// How many steps have been played (each in the `PreUpdate` of its frame).
        pub(crate) fn played(&self) -> u64 {
            self.played
        }

        /// Queue a drag's steps and then its reply. The drag holds the mouse until the reply has
        /// been played ([`Self::drag_refusal`]).
        pub(crate) fn push_drag(
            &mut self,
            steps: Vec<Step>,
            reply: RpcResultSender<Result<String, String>>,
            message: String,
        ) {
            for step in steps {
                self.push(step);
            }
            self.drag_end = self.push(Step::Done(reply, message));
        }

        /// The refusal a mouse or pointer command gets while a `/drag_at` holds the mouse: gates,
        /// not queues (docs/adr/2026-11-17-console-command-conventions.md, rule 3). It lasts
        /// until the drag's reply has been played, a frame after its release, so the HUD and the
        /// pointer pipeline have had the release by then. A click sent meanwhile would end the
        /// drag in the HUD, and an aim would keep the release from it.
        pub(crate) fn drag_refusal(&self) -> Option<String> {
            (self.played < self.drag_end).then(|| {
                reply::refusal(
                    "a drag is in progress (drag_at); retry when it completes",
                    Some(serde_json::json!({ "holder": "drag_at" })),
                )
            })
        }

        /// Says which of the standalone's `/hud_click` and `/hud_fill` still owes the HUD its
        /// click or its typing, or that neither does. react_hud_cef/automation.rs keeps it, from
        /// its queue of calls.
        #[cfg(any(all(not(target_arch = "wasm32"), feature = "react-hud-cef"), test))]
        pub(crate) fn set_hud_holder(&mut self, holder: Option<&'static str>) {
            self.hud_holder = holder;
        }

        /// The refusal a `/drag_at` gets while a `/hud_click` or `/hud_fill` has not replied.
        /// Such a command clicks once the page has said where its control is, which would end
        /// the drag in the HUD, and the drag's press would take the focus a fill types into.
        pub(crate) fn hud_refusal(&self) -> Option<String> {
            self.hud_holder.map(|holder| {
                reply::refusal(
                    format!("a HUD command holds the mouse ({holder}); retry when it has replied"),
                    Some(serde_json::json!({ "holder": holder })),
                )
            })
        }

        fn pop(&mut self) -> Option<Step> {
            let step = self.steps.pop_front()?;
            self.played += 1;
            Some(step)
        }

        #[cfg(test)]
        pub fn steps(&self) -> usize {
            self.steps.len()
        }
    }

    /// Type `text` a key at a time, as a keyboard would: each character's press carries it as its
    /// text, on a key code that binds nothing, so the world acts on none of it. `reply` answers
    /// with `message` once the last key is up. For `/hud_fill` (react_hud_cef/automation.rs).
    #[cfg(any(all(not(target_arch = "wasm32"), feature = "react-hud-cef"), test))]
    pub fn queue_typing(
        script: &mut InputScript,
        text: &str,
        reply: RpcResultSender<Result<String, String>>,
        message: String,
    ) {
        use bevy::input::keyboard::NativeKeyCode;

        for c in text.chars() {
            let (key_code, logical_key, text) = match c {
                '\n' => (KeyCode::Enter, Key::Enter, "\r".to_owned()),
                c => (
                    KeyCode::Unidentified(NativeKeyCode::Unidentified),
                    Key::Character(c.to_string().as_str().into()),
                    c.to_string(),
                ),
            };
            for state in [ButtonState::Pressed, ButtonState::Released] {
                script.push(Step::Key {
                    key_code,
                    logical_key: logical_key.clone(),
                    text: Some(text.clone()),
                    state,
                });
            }
        }
        script.push(Step::Done(reply, message));
    }

    pub enum Step {
        Key {
            key_code: KeyCode,
            logical_key: Key,
            text: Option<String>,
            state: ButtonState,
        },
        /// Set the cursor at a window position, as a jump: no mouse motion
        Cursor(Vec2),
        /// Move the cursor to a window position, reporting the move as mouse motion by `delta`,
        /// as a mouse moving there would
        Move {
            position: Vec2,
            delta: Vec2,
        },
        Button(MouseButton, ButtonState),
        Done(RpcResultSender<Result<String, String>>, String),
    }

    /// Before bevy's input systems, so the events are read in the frame they are written.
    pub fn play_input_script(
        mut script: ResMut<InputScript>,
        mut windows: Query<(Entity, &mut Window), With<PrimaryWindow>>,
        mut keys: EventWriter<KeyboardInput>,
        mut buttons: EventWriter<MouseButtonInput>,
        mut motion: EventWriter<MouseMotion>,
    ) {
        let Some(step) = script.pop() else {
            return;
        };
        let Ok((window_entity, mut window)) = windows.single_mut() else {
            if let Step::Done(reply, _) = step {
                reply.send(Err("no primary window".to_owned()));
            }
            return;
        };
        match step {
            Step::Key {
                key_code,
                logical_key,
                text,
                state,
            } => {
                keys.write(KeyboardInput {
                    key_code,
                    logical_key,
                    state,
                    text: text
                        .filter(|_| state == ButtonState::Pressed)
                        .map(Into::into),
                    repeat: false,
                    window: window_entity,
                });
            }
            Step::Cursor(position) => window.set_cursor_position(Some(position)),
            Step::Move { position, delta } => {
                window.set_cursor_position(Some(position));
                motion.write(MouseMotion { delta });
            }
            Step::Button(button, state) => {
                buttons.write(MouseButtonInput {
                    button,
                    state,
                    window: window_entity,
                });
            }
            Step::Done(reply, message) => reply.send(Ok(message)),
        }
    }

    // --- /press_key ---

    /// Press a key as the keyboard would: the world and the HUD both get it. The key is named as
    /// DOM `KeyboardEvent.code` names it (`KeyB`, `Digit1`, `Numpad1`, `Space`, `Enter`, `Escape`,
    /// `ArrowUp`, `F1`, ...)
    #[derive(clap::Parser, ConsoleCommand)]
    #[command(name = "/press_key")]
    pub struct PressKeyCommand {
        /// the key's code name
        code: String,
        /// `down` presses without releasing, `up` releases; a press and release by default
        #[arg(long)]
        state: Option<String>,
    }

    pub fn press_key_cmd(
        mut input: ConsoleCommand<PressKeyCommand>,
        mut script: ResMut<InputScript>,
        mut pending: ResMut<PendingConsoleResponses>,
    ) {
        let Some(Ok(command)) = input.take() else {
            return;
        };
        let Some((key_code, logical_key, text)) = key_from_code(&command.code) else {
            input.reply_failed(format!("unknown key code `{}`", command.code));
            return;
        };
        let states: &[ButtonState] = match command.state.as_deref() {
            None => &[ButtonState::Pressed, ButtonState::Released],
            Some("down") => &[ButtonState::Pressed],
            Some("up") => &[ButtonState::Released],
            Some(other) => {
                input.reply_failed(format!("unknown state `{other}`: use down or up"));
                return;
            }
        };
        for state in states {
            script.push(Step::Key {
                key_code,
                logical_key: logical_key.clone(),
                text: text.clone(),
                state: *state,
            });
        }
        let (reply, rx) = RpcResultSender::channel();
        script.push(Step::Done(reply, format!("pressed {}", command.code)));
        pending.push_receiver(rx, |result| result, input.take_responder());
    }

    // --- /click_at ---

    /// Click at a window position, in logical pixels from the top left (or, with --normalized,
    /// 0 to 1 of the window from the top left), as the mouse would: the HUD gets it where it is
    /// opaque, the world elsewhere. Moves the system cursor there. Refused while a /drag_at holds
    /// the mouse, and on the web while a /click_at, /hud_click or /hud_fill is still running.
    /// Replies JSON {"x", "y"} in pixels, "normalized" {"x", "y"}, "button", the window's
    /// "screen" {"width", "height", "scale"} and, on the web, "input": "trusted" or "synthetic"
    #[derive(clap::Parser, ConsoleCommand)]
    #[command(name = "/click_at")]
    pub struct ClickAtCommand {
        x: f32,
        y: f32,
        /// `left` (default), `right` or `middle`
        #[arg(long)]
        button: Option<String>,
        /// x and y are 0 to 1 of the window from the top left, not pixels
        #[arg(long)]
        normalized: bool,
    }

    pub fn click_at_cmd(
        mut input: ConsoleCommand<ClickAtCommand>,
        windows: Query<&Window, With<PrimaryWindow>>,
        mut script: ResMut<InputScript>,
        mut pending: ResMut<PendingConsoleResponses>,
    ) {
        let Some(Ok(command)) = input.take() else {
            return;
        };
        if let Some(refusal) = script.drag_refusal() {
            input.reply_failed(refusal);
            return;
        }
        let Some(screen) = Screen::primary(&windows) else {
            input.reply_failed("no primary window");
            return;
        };
        let button = match mouse_button(command.button.as_deref()) {
            Ok(button) => button,
            Err(e) => {
                input.reply_failed(e);
                return;
            }
        };
        let position = match window_point(command.x, command.y, command.normalized, &screen) {
            Ok(position) => position,
            Err(e) => {
                input.reply_failed(e);
                return;
            }
        };
        for step in [
            Step::Cursor(position),
            Step::Button(button, ButtonState::Pressed),
            Step::Button(button, ButtonState::Released),
        ] {
            script.push(step);
        }
        let (reply, rx) = RpcResultSender::channel();
        script.push(Step::Done(
            reply,
            click_at_reply(position, button, &screen).to_string(),
        ));
        pending.push_receiver(rx, |result| result, input.take_responder());
    }

    /// The mouse button `--button` names: `left` when it names none.
    fn mouse_button(name: Option<&str>) -> Result<MouseButton, String> {
        match name {
            None | Some("left") => Ok(MouseButton::Left),
            Some("right") => Ok(MouseButton::Right),
            Some("middle") => Ok(MouseButton::Middle),
            Some(other) => Err(format!(
                "unknown button `{other}`: use left, right or middle"
            )),
        }
    }

    fn button_name(button: MouseButton) -> &'static str {
        match button {
            MouseButton::Right => "right",
            MouseButton::Middle => "middle",
            _ => "left",
        }
    }

    /// A window position in logical pixels, from pixels or, with `normalized`, 0 to 1 of the
    /// window from the top left. Refuses a coordinate that is no finite number: clap's `f32`
    /// takes `nan` and `inf`, and a drag would report them as mouse motion.
    pub(crate) fn window_point(
        x: f32,
        y: f32,
        normalized: bool,
        screen: &Screen,
    ) -> Result<Vec2, String> {
        if !(x.is_finite() && y.is_finite()) {
            return Err("the coordinates must be finite numbers".to_owned());
        }
        if normalized {
            reply::normalized_point(x, y).map(|point| screen.to_pixels(point))
        } else {
            Ok(Vec2::new(x, y))
        }
    }

    /// A drag's end, refused outside the window: past its edge the window has no cursor, so the
    /// HUD would get no release there.
    fn inside_window(point: Vec2, screen: &Screen) -> Result<Vec2, String> {
        let inside =
            point.x >= 0.0 && point.y >= 0.0 && point.x < screen.width && point.y < screen.height;
        if inside {
            Ok(point)
        } else {
            Err(format!(
                "({}, {}) is outside the window ({} by {}): a drag presses and releases inside it",
                point.x, point.y, screen.width, screen.height
            ))
        }
    }

    fn point_json(position: Vec2) -> serde_json::Value {
        serde_json::json!({ "x": reply::round(position.x), "y": reply::round(position.y) })
    }

    fn normalized_json(position: Vec2, screen: &Screen) -> serde_json::Value {
        let normalized = screen.to_normalized(position);
        serde_json::json!({
            "x": reply::round_fine(normalized.x),
            "y": reply::round_fine(normalized.y),
        })
    }

    /// `/click_at`'s reply: where it clicked, in pixels and normalized, and on what window.
    pub(crate) fn click_at_reply(
        position: Vec2,
        button: MouseButton,
        screen: &Screen,
    ) -> serde_json::Value {
        serde_json::json!({
            "x": reply::round(position.x),
            "y": reply::round(position.y),
            "normalized": normalized_json(position, screen),
            "button": button_name(button),
            "screen": screen.to_json(),
        })
    }

    // --- /drag_at ---

    /// Frames a drag's moves take without `--frames`.
    const DEFAULT_DRAG_FRAMES: u32 = 20;
    /// The most frames `/drag_at --frames` takes.
    const MAX_DRAG_FRAMES: u32 = 600;

    /// Drag the mouse: press at x1 y1, move to x2 y2 over --frames frames, one move a frame, and
    /// release there. Positions are logical pixels from the top left (or, with --normalized, 0 to
    /// 1 of the window from the top left), both inside the window. Each move sets the system
    /// cursor and is reported as mouse motion, as a moving mouse is, so the HUD, scene UI and an
    /// entity's PetDrag get it as a person's drag, and with the left-drag camera's setting on a
    /// drag over the world starts that camera's pan. The release is queued with the press, so it
    /// is always played. The drag holds the mouse: until it has replied, /drag_at, /click_at,
    /// /hud_click, /hud_fill, /hover_entity and /click_entity are refused with {"refused",
    /// "cause": {"holder": "drag_at"}}, and it is refused itself, the cause naming the holder,
    /// while /hover_entity or /click_entity runs or holds a press and while a /hud_click or
    /// /hud_fill has not replied. On the web the page runs the drag: it and the two entity
    /// commands do not refuse each other, a /click_at that is still running holds the mouse as
    /// well, the left-drag camera's pan lasts only while the browser grants the pointer lock
    /// (/left_drag_state says why a pan ended), and with no test runner the drag is DOM events,
    /// which the browser grants no pointer lock. Replies, once the release has been played, JSON
    /// "from" and "to" {"x", "y"} in pixels, "normalized" {"from", "to"}, "frames", "button", the
    /// window's "screen" {"width", "height", "scale"} and, on the web, "input": "trusted" or
    /// "synthetic"
    #[derive(clap::Parser, ConsoleCommand)]
    #[command(name = "/drag_at")]
    pub struct DragAtCommand {
        x1: f32,
        y1: f32,
        x2: f32,
        y2: f32,
        /// `left` (default), `right` or `middle`
        #[arg(long)]
        button: Option<String>,
        /// the positions are 0 to 1 of the window from the top left, not pixels
        #[arg(long)]
        normalized: bool,
        /// frames the moves take, one move a frame: 1 to 600
        #[arg(long, default_value_t = DEFAULT_DRAG_FRAMES)]
        frames: u32,
    }

    pub fn drag_at_cmd(
        mut input: ConsoleCommand<DragAtCommand>,
        windows: Query<&Window, With<PrimaryWindow>>,
        mut script: ResMut<InputScript>,
        pointer_job: Res<pointer::PointerJob>,
        mut pending: ResMut<PendingConsoleResponses>,
    ) {
        let Some(Ok(command)) = input.take() else {
            return;
        };
        if let Some(refusal) = script
            .drag_refusal()
            .or_else(|| script.hud_refusal())
            .or_else(|| pointer_job.drag_refusal())
        {
            input.reply_failed(refusal);
            return;
        }
        let Some(screen) = Screen::primary(&windows) else {
            input.reply_failed("no primary window");
            return;
        };
        let (frames, button, from, to) = match drag_request(&command, &screen) {
            Ok(request) => request,
            Err(e) => {
                input.reply_failed(e);
                return;
            }
        };
        let (reply, rx) = RpcResultSender::channel();
        script.push_drag(
            drag_steps(from, to, frames, button),
            reply,
            drag_at_reply(from, to, frames, button, &screen).to_string(),
        );
        pending.push_receiver(rx, |result| result, input.take_responder());
    }

    /// What a `/drag_at` asks for, checked: the frames, the button, and both ends, in the window.
    pub(crate) fn drag_request(
        command: &DragAtCommand,
        screen: &Screen,
    ) -> Result<(u32, MouseButton, Vec2, Vec2), String> {
        let frames = drag_frames(command.frames)?;
        let button = mouse_button(command.button.as_deref())?;
        let end = |x, y| {
            window_point(x, y, command.normalized, screen)
                .and_then(|point| inside_window(point, screen))
        };
        Ok((
            frames,
            button,
            end(command.x1, command.y1)?,
            end(command.x2, command.y2)?,
        ))
    }

    /// The refusal for `--frames` out of 1 to [`MAX_DRAG_FRAMES`].
    pub(crate) fn drag_frames(frames: u32) -> Result<u32, String> {
        if (1..=MAX_DRAG_FRAMES).contains(&frames) {
            Ok(frames)
        } else {
            Err(format!("frames must be 1 to {MAX_DRAG_FRAMES}"))
        }
    }

    /// The cursor set at `from`, the press, `frames` moves ending at `to`, and the release.
    pub(crate) fn drag_steps(from: Vec2, to: Vec2, frames: u32, button: MouseButton) -> Vec<Step> {
        let mut steps = vec![
            Step::Cursor(from),
            Step::Button(button, ButtonState::Pressed),
        ];
        let mut at = from;
        for frame in 1..=frames {
            let position = from.lerp(to, frame as f32 / frames as f32);
            steps.push(Step::Move {
                position,
                delta: position - at,
            });
            at = position;
        }
        steps.push(Step::Button(button, ButtonState::Released));
        steps
    }

    /// `/drag_at`'s reply: where it pressed and released, in pixels and normalized, over how many
    /// frames, and on what window.
    pub(crate) fn drag_at_reply(
        from: Vec2,
        to: Vec2,
        frames: u32,
        button: MouseButton,
        screen: &Screen,
    ) -> serde_json::Value {
        serde_json::json!({
            "from": point_json(from),
            "to": point_json(to),
            "normalized": {
                "from": normalized_json(from, screen),
                "to": normalized_json(to, screen),
            },
            "frames": frames,
            "button": button_name(button),
            "screen": screen.to_json(),
        })
    }

    const LETTERS: [KeyCode; 26] = [
        KeyCode::KeyA,
        KeyCode::KeyB,
        KeyCode::KeyC,
        KeyCode::KeyD,
        KeyCode::KeyE,
        KeyCode::KeyF,
        KeyCode::KeyG,
        KeyCode::KeyH,
        KeyCode::KeyI,
        KeyCode::KeyJ,
        KeyCode::KeyK,
        KeyCode::KeyL,
        KeyCode::KeyM,
        KeyCode::KeyN,
        KeyCode::KeyO,
        KeyCode::KeyP,
        KeyCode::KeyQ,
        KeyCode::KeyR,
        KeyCode::KeyS,
        KeyCode::KeyT,
        KeyCode::KeyU,
        KeyCode::KeyV,
        KeyCode::KeyW,
        KeyCode::KeyX,
        KeyCode::KeyY,
        KeyCode::KeyZ,
    ];

    const DIGITS: [KeyCode; 10] = [
        KeyCode::Digit0,
        KeyCode::Digit1,
        KeyCode::Digit2,
        KeyCode::Digit3,
        KeyCode::Digit4,
        KeyCode::Digit5,
        KeyCode::Digit6,
        KeyCode::Digit7,
        KeyCode::Digit8,
        KeyCode::Digit9,
    ];

    /// The numpad's digits, which the quick emotes are bound to (`QuickEmote0` to `QuickEmote9`).
    const NUMPAD: [KeyCode; 10] = [
        KeyCode::Numpad0,
        KeyCode::Numpad1,
        KeyCode::Numpad2,
        KeyCode::Numpad3,
        KeyCode::Numpad4,
        KeyCode::Numpad5,
        KeyCode::Numpad6,
        KeyCode::Numpad7,
        KeyCode::Numpad8,
        KeyCode::Numpad9,
    ];

    const FUNCTION_KEYS: [(KeyCode, Key); 12] = [
        (KeyCode::F1, Key::F1),
        (KeyCode::F2, Key::F2),
        (KeyCode::F3, Key::F3),
        (KeyCode::F4, Key::F4),
        (KeyCode::F5, Key::F5),
        (KeyCode::F6, Key::F6),
        (KeyCode::F7, Key::F7),
        (KeyCode::F8, Key::F8),
        (KeyCode::F9, Key::F9),
        (KeyCode::F10, Key::F10),
        (KeyCode::F11, Key::F11),
        (KeyCode::F12, Key::F12),
    ];

    /// A DOM `KeyboardEvent.code` name -> the key code, the logical key an unshifted US layout
    /// gives, and the text it types.
    pub fn key_from_code(code: &str) -> Option<(KeyCode, Key, Option<String>)> {
        let single = |s: &str| {
            let mut chars = s.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => Some(c),
                _ => None,
            }
        };
        if let Some(c) = code.strip_prefix("Key").and_then(single) {
            if c.is_ascii_uppercase() {
                let text = c.to_ascii_lowercase().to_string();
                return Some((
                    LETTERS[(c as u8 - b'A') as usize],
                    Key::Character(text.as_str().into()),
                    Some(text),
                ));
            }
        }
        if let Some(c) = code.strip_prefix("Digit").and_then(single) {
            if c.is_ascii_digit() {
                let text = c.to_string();
                return Some((
                    DIGITS[(c as u8 - b'0') as usize],
                    Key::Character(text.as_str().into()),
                    Some(text),
                ));
            }
        }
        if let Some(c) = code.strip_prefix("Numpad").and_then(single) {
            if c.is_ascii_digit() {
                let text = c.to_string();
                return Some((
                    NUMPAD[(c as u8 - b'0') as usize],
                    Key::Character(text.as_str().into()),
                    Some(text),
                ));
            }
        }
        if let Some(n) = code.strip_prefix('F').and_then(|n| n.parse::<usize>().ok()) {
            let (key_code, key) = FUNCTION_KEYS.get(n.checked_sub(1)?)?.clone();
            return Some((key_code, key, None));
        }
        let character = |text: &'static str| Key::Character(text.into());
        let (key_code, key, text): (KeyCode, Key, Option<&str>) = match code {
            "Space" => (KeyCode::Space, Key::Space, Some(" ")),
            "Enter" => (KeyCode::Enter, Key::Enter, Some("\r")),
            "Tab" => (KeyCode::Tab, Key::Tab, Some("\t")),
            "Escape" => (KeyCode::Escape, Key::Escape, None),
            "Backspace" => (KeyCode::Backspace, Key::Backspace, None),
            "Delete" => (KeyCode::Delete, Key::Delete, None),
            "ArrowUp" => (KeyCode::ArrowUp, Key::ArrowUp, None),
            "ArrowDown" => (KeyCode::ArrowDown, Key::ArrowDown, None),
            "ArrowLeft" => (KeyCode::ArrowLeft, Key::ArrowLeft, None),
            "ArrowRight" => (KeyCode::ArrowRight, Key::ArrowRight, None),
            "Home" => (KeyCode::Home, Key::Home, None),
            "End" => (KeyCode::End, Key::End, None),
            "PageUp" => (KeyCode::PageUp, Key::PageUp, None),
            "PageDown" => (KeyCode::PageDown, Key::PageDown, None),
            "ShiftLeft" => (KeyCode::ShiftLeft, Key::Shift, None),
            "ShiftRight" => (KeyCode::ShiftRight, Key::Shift, None),
            "ControlLeft" => (KeyCode::ControlLeft, Key::Control, None),
            "ControlRight" => (KeyCode::ControlRight, Key::Control, None),
            "AltLeft" => (KeyCode::AltLeft, Key::Alt, None),
            "AltRight" => (KeyCode::AltRight, Key::Alt, None),
            "Minus" => (KeyCode::Minus, character("-"), Some("-")),
            "Equal" => (KeyCode::Equal, character("="), Some("=")),
            "Comma" => (KeyCode::Comma, character(","), Some(",")),
            "Period" => (KeyCode::Period, character("."), Some(".")),
            "Slash" => (KeyCode::Slash, character("/"), Some("/")),
            "Semicolon" => (KeyCode::Semicolon, character(";"), Some(";")),
            "Quote" => (KeyCode::Quote, character("'"), Some("'")),
            "Backquote" => (KeyCode::Backquote, character("`"), Some("`")),
            "BracketLeft" => (KeyCode::BracketLeft, character("["), Some("[")),
            "BracketRight" => (KeyCode::BracketRight, character("]"), Some("]")),
            "Backslash" => (KeyCode::Backslash, character("\\"), Some("\\")),
            _ => return None,
        };
        Some((key_code, key, text.map(String::from)))
    }
}

#[cfg(feature = "remote")]
pub mod remote {
    //! A loopback Bevy Remote Protocol server that runs a console command from outside the
    //! process, for the native clients in end-to-end tests and for agents: `dcl/console`
    //! (`{"command": "/teleport 10 20"}`) answers with a call id, and `dcl/console_result`
    //! (`{"id": 1}`) with `{"done": false}` until the command has answered, then with `{"done":
    //! true, "ok": ..., "output": ...}`. Commands answer asynchronously (a login, a walk), and a
    //! Remote Protocol method answers within the frame, hence the two calls.
    //!
    //! Any page open on the machine can post to loopback, so both methods need the run's token
    //! (`"token"`, the one the server was started with: `--automation-token`, else
    //! `DCL_AUTOMATION_TOKEN`). The server exists only with a token. They are the server's only
    //! methods: Bevy's own (`bevy/query`, `bevy/insert`, `bevy/destroy`, ...) check no token.

    use std::collections::BTreeMap;

    use bevy::prelude::*;
    use bevy::remote::{
        error_codes, http::RemoteHttpPlugin, BrpError, BrpResult, RemoteMethods, RemotePlugin,
    };
    use common::rpc::{RpcResultReceiver, RpcResultSender};
    use serde_json::{json, Value};
    use system_bridge::{SystemApi, SystemBridge};

    /// Uncollected results kept; past it the oldest calls are dropped.
    const MAX_PENDING: usize = 256;

    /// The run's token, and the commands sent over the Remote Protocol by call id until their
    /// result is collected.
    #[derive(Resource)]
    pub struct ConsoleCalls {
        token: String,
        last_id: u64,
        pending: BTreeMap<u64, RpcResultReceiver<Result<String, String>>>,
    }

    impl ConsoleCalls {
        fn new(token: String) -> Self {
            Self {
                token,
                last_id: 0,
                pending: BTreeMap::new(),
            }
        }
    }

    const METHODS: [&str; 2] = ["dcl/console", "dcl/console_result"];

    /// The Remote Protocol server: the console's two methods, alone, on loopback at `port`
    /// (`AutomationOptions::server` builds it from the launch options).
    pub struct ConsoleServerPlugin {
        pub port: u16,
        /// Not empty.
        pub token: String,
    }

    impl Plugin for ConsoleServerPlugin {
        fn build(&self, app: &mut App) {
            app.insert_resource(ConsoleCalls::new(self.token.clone()));
            // `RemotePlugin` has no public empty constructor: it registers Bevy's methods with
            // these, and the method table is then cut down to these. Loopback only, as
            // `RemoteHttpPlugin` binds by default
            app.add_plugins((
                RemotePlugin::default()
                    .with_method(METHODS[0], console_send)
                    .with_method(METHODS[1], console_result),
                RemoteHttpPlugin::default().with_port(self.port),
            ));
            let all = app.world().resource::<RemoteMethods>();
            let mut kept = RemoteMethods::new();
            for name in METHODS {
                if let Some(&id) = all.get(name) {
                    kept.insert(name, id);
                }
            }
            app.insert_resource(kept);
        }
    }

    fn invalid_params(message: &str) -> BrpError {
        BrpError {
            code: error_codes::INVALID_PARAMS,
            message: message.to_owned(),
            data: None,
        }
    }

    /// A call is let through only with the run's token.
    pub(super) fn authorize(expected: &str, given: Option<&str>) -> Result<(), String> {
        match given {
            Some(given) if given == expected => Ok(()),
            _ => Err("missing or wrong \"token\"".to_owned()),
        }
    }

    fn check_token(calls: &ConsoleCalls, params: &Option<Value>) -> Result<(), BrpError> {
        let given = params
            .as_ref()
            .and_then(|p| p.get("token"))
            .and_then(Value::as_str);
        authorize(&calls.token, given).map_err(|message| invalid_params(&message))
    }

    fn console_send(
        In(params): In<Option<Value>>,
        bridge: Res<SystemBridge>,
        mut calls: ResMut<ConsoleCalls>,
    ) -> BrpResult {
        check_token(&calls, &params)?;
        let line = params
            .as_ref()
            .and_then(|p| p.get("command"))
            .and_then(Value::as_str)
            .ok_or_else(|| invalid_params("expected {\"command\": \"/name args\"}"))?;
        if line.trim().is_empty() {
            return Err(invalid_params("empty command"));
        }
        let (sx, rx) = RpcResultSender::channel();
        bridge
            .sender
            .send(SystemApi::ConsoleLine(line.to_owned(), sx))
            .map_err(|_| BrpError {
                code: error_codes::INTERNAL_ERROR,
                message: "engine channel closed".to_owned(),
                data: None,
            })?;
        calls.last_id += 1;
        let id = calls.last_id;
        calls.pending.insert(id, rx);
        while calls.pending.len() > MAX_PENDING {
            calls.pending.pop_first();
        }
        Ok(json!({ "id": id }))
    }

    fn console_result(In(params): In<Option<Value>>, mut calls: ResMut<ConsoleCalls>) -> BrpResult {
        check_token(&calls, &params)?;
        let id = params
            .as_ref()
            .and_then(|p| p.get("id"))
            .and_then(Value::as_u64)
            .ok_or_else(|| invalid_params("expected {\"id\": <call id>}"))?;
        let Some(rx) = calls.pending.get_mut(&id) else {
            return Err(invalid_params("unknown or already collected call id"));
        };
        let result = match rx.poll_once() {
            Ok(None) => return Ok(json!({ "done": false })),
            Ok(Some(result)) => result,
            Err(()) => Err("command response dropped".to_owned()),
        };
        calls.pending.remove(&id);
        let (ok, output) = match result {
            Ok(output) => (true, output),
            Err(e) => (false, e),
        };
        Ok(json!({ "done": true, "ok": ok, "output": output }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_click_replies_where_it_landed_and_on_what_window() {
        let screen = console::reply::Screen {
            width: 1600.0,
            height: 900.0,
            scale: 2.0,
        };
        let reply = input::click_at_reply(Vec2::new(800.0, 225.0), MouseButton::Right, &screen);
        assert_eq!(reply["x"], 800.0);
        assert_eq!(reply["y"], 225.0);
        assert_eq!(reply["normalized"]["x"], 0.5);
        assert_eq!(reply["normalized"]["y"], 0.25);
        assert_eq!(reply["button"], "right");
        assert_eq!(reply["screen"]["width"], 1600.0);
        assert_eq!(reply["screen"]["scale"], 2.0);
    }

    #[test]
    fn a_drag_replies_where_it_pressed_and_released_and_over_how_many_frames() {
        let screen = console::reply::Screen {
            width: 1600.0,
            height: 900.0,
            scale: 2.0,
        };
        let reply = input::drag_at_reply(
            Vec2::new(400.0, 450.0),
            Vec2::new(1200.0, 450.0),
            20,
            MouseButton::Left,
            &screen,
        );
        assert_eq!(reply["from"]["x"], 400.0);
        assert_eq!(reply["to"]["x"], 1200.0);
        assert_eq!(reply["normalized"]["from"]["x"], 0.25);
        assert_eq!(reply["normalized"]["to"]["x"], 0.75);
        assert_eq!(reply["normalized"]["to"]["y"], 0.5);
        assert_eq!(reply["frames"], 20);
        assert_eq!(reply["button"], "left");
        assert_eq!(reply["screen"]["height"], 900.0);
    }

    #[test]
    fn a_drag_presses_moves_a_frame_at_a_time_and_always_ends_released() {
        use bevy::input::ButtonState;
        use input::Step;
        let (from, to) = (Vec2::new(10.0, 20.0), Vec2::new(50.0, 20.0));
        let steps = input::drag_steps(from, to, 4, MouseButton::Right);
        assert_eq!(steps.len(), 2 + 4 + 1);
        assert!(matches!(steps[0], Step::Cursor(at) if at == from));
        assert!(matches!(
            steps[1],
            Step::Button(MouseButton::Right, ButtonState::Pressed)
        ));
        let moves: Vec<(Vec2, Vec2)> = steps[2..6]
            .iter()
            .map(|step| match step {
                Step::Move { position, delta } => (*position, *delta),
                _ => panic!("expected a move"),
            })
            .collect();
        // evenly spaced, each reported as the motion from the one before, ending at `to`
        assert_eq!(
            moves,
            [20.0, 30.0, 40.0, 50.0].map(|x| (Vec2::new(x, 20.0), Vec2::new(10.0, 0.0)))
        );
        assert!(matches!(
            steps[6],
            Step::Button(MouseButton::Right, ButtonState::Released)
        ));
        assert_eq!(input::drag_frames(20), Ok(20));
        assert_eq!(
            input::drag_frames(0),
            Err("frames must be 1 to 600".to_owned())
        );
        assert!(input::drag_frames(601).is_err());
    }

    #[test]
    fn coordinates_that_are_no_finite_number_are_refused() {
        let screen = console::reply::Screen {
            width: 1280.0,
            height: 720.0,
            scale: 1.0,
        };
        let refusal = Err("the coordinates must be finite numbers".to_owned());
        for (x, y) in [
            (f32::NAN, 100.0),
            (100.0, f32::INFINITY),
            (f32::NEG_INFINITY, 0.5),
        ] {
            for normalized in [false, true] {
                assert_eq!(input::window_point(x, y, normalized, &screen), refusal);
            }
        }
        // a click may still land past the window's edge, as before
        assert_eq!(
            input::window_point(1400.0, 50.0, false, &screen),
            Ok(Vec2::new(1400.0, 50.0))
        );
    }

    #[test]
    fn a_drag_refuses_ends_that_are_not_finite_or_outside_the_window() {
        use clap::Parser;
        let screen = console::reply::Screen {
            width: 1280.0,
            height: 720.0,
            scale: 1.0,
        };
        let request = |args: &[&str]| {
            let line = ["/drag_at"].into_iter().chain(args.iter().copied());
            let command = input::DragAtCommand::try_parse_from(line).unwrap();
            input::drag_request(&command, &screen)
        };
        let not_finite = Err("the coordinates must be finite numbers".to_owned());
        assert_eq!(
            request(&["100", "100", "nan", "100", "--button", "right"]),
            not_finite
        );
        assert_eq!(request(&["inf", "100", "200", "100"]), not_finite);
        assert_eq!(
            request(&["640", "360", "1400", "360"]),
            Err(
                "(1400, 360) is outside the window (1280 by 720): a drag presses and releases inside it"
                    .to_owned()
            )
        );
        assert!(request(&["640", "720", "700", "360"]).is_err());
        assert!(request(&["1280", "0", "700", "360"]).is_err());
        // the last pixel is inside, and a normalized 1 is the last pixel
        assert_eq!(
            request(&["0", "0", "1279", "719", "--frames", "2"]),
            Ok((2, MouseButton::Left, Vec2::ZERO, Vec2::new(1279.0, 719.0)))
        );
        assert_eq!(
            request(&["0", "0", "1", "1", "--normalized"]).map(|(.., to)| to),
            Ok(Vec2::new(1279.0, 719.0))
        );
    }

    #[test]
    fn a_played_drag_moves_the_cursor_reports_the_motion_and_holds_the_mouse_until_its_reply() {
        use bevy::input::{
            keyboard::KeyboardInput,
            mouse::{MouseButtonInput, MouseMotion},
            ButtonState,
        };
        use bevy::window::PrimaryWindow;
        use input::InputScript;

        let mut app = App::new();
        app.add_event::<KeyboardInput>()
            .add_event::<MouseButtonInput>()
            .add_event::<MouseMotion>()
            .init_resource::<InputScript>()
            .add_systems(PreUpdate, input::play_input_script);
        let window = app
            .world_mut()
            .spawn((Window::default(), PrimaryWindow))
            .id();
        let cursor = |app: &App| app.world().get::<Window>(window).unwrap().cursor_position();
        // what the frame just played wrote
        let motion = |app: &App| -> Vec<Vec2> {
            app.world()
                .resource::<Events<MouseMotion>>()
                .iter_current_update_events()
                .map(|motion| motion.delta)
                .collect()
        };
        let buttons = |app: &App| -> Vec<(MouseButton, ButtonState)> {
            app.world()
                .resource::<Events<MouseButtonInput>>()
                .iter_current_update_events()
                .map(|input| (input.button, input.state))
                .collect()
        };
        let refused = |app: &App| app.world().resource::<InputScript>().drag_refusal();

        assert_eq!(refused(&app), None);
        let (from, to) = (Vec2::new(100.0, 200.0), Vec2::new(140.0, 200.0));
        let (reply, mut rx) = common::rpc::RpcResultSender::channel();
        app.world_mut().resource_mut::<InputScript>().push_drag(
            input::drag_steps(from, to, 2, MouseButton::Left),
            reply,
            "dragged".to_owned(),
        );
        let refusal: serde_json::Value =
            serde_json::from_str(&refused(&app).expect("a queued drag holds the mouse")).unwrap();
        assert_eq!(
            refusal["refused"],
            "a drag is in progress (drag_at); retry when it completes"
        );
        assert_eq!(refusal["cause"]["holder"], "drag_at");

        // the cursor jumps to the start with no motion, then the press
        app.update();
        assert_eq!(cursor(&app), Some(from));
        assert!(motion(&app).is_empty());
        app.update();
        assert_eq!(buttons(&app), [(MouseButton::Left, ButtonState::Pressed)]);
        // each move sets the cursor and reports the way there as mouse motion
        app.update();
        assert_eq!(cursor(&app), Some(Vec2::new(120.0, 200.0)));
        assert_eq!(motion(&app), [Vec2::new(20.0, 0.0)]);
        assert!(buttons(&app).is_empty());
        app.update();
        assert_eq!(cursor(&app), Some(to));
        assert_eq!(motion(&app), [Vec2::new(20.0, 0.0)]);
        // the release; the drag holds the mouse until its reply plays, a frame later
        app.update();
        assert_eq!(buttons(&app), [(MouseButton::Left, ButtonState::Released)]);
        assert!(refused(&app).is_some());
        assert!(rx.try_recv().is_err());
        app.update();
        assert_eq!(refused(&app), None);
        assert_eq!(rx.try_recv().ok(), Some(Ok("dragged".to_owned())));
    }

    #[test]
    fn a_hud_click_or_fill_that_has_not_replied_refuses_a_drag_naming_it() {
        let mut script = input::InputScript::default();
        assert_eq!(script.hud_refusal(), None);
        script.set_hud_holder(Some("hud_fill"));
        let refusal: serde_json::Value =
            serde_json::from_str(&script.hud_refusal().expect("a fill holds the mouse")).unwrap();
        assert_eq!(
            refusal["refused"],
            "a HUD command holds the mouse (hud_fill); retry when it has replied"
        );
        assert_eq!(refusal["cause"]["holder"], "hud_fill");
        // it is no drag: the commands a drag refuses still run
        assert_eq!(script.drag_refusal(), None);
        script.set_hud_holder(None);
        assert_eq!(script.hud_refusal(), None);
    }

    #[test]
    fn key_codes_name_keys_as_the_dom_does() {
        use bevy::input::keyboard::Key;
        let (code, key, text) = input::key_from_code("KeyB").unwrap();
        assert_eq!(code, KeyCode::KeyB);
        assert_eq!(key, Key::Character("b".into()));
        assert_eq!(text.as_deref(), Some("b"));
        assert_eq!(input::key_from_code("Digit7").unwrap().0, KeyCode::Digit7);
        let (code, key, text) = input::key_from_code("Numpad5").unwrap();
        assert_eq!(code, KeyCode::Numpad5);
        assert_eq!(key, Key::Character("5".into()));
        assert_eq!(text.as_deref(), Some("5"));
        assert_eq!(input::key_from_code("F12").unwrap().1, Key::F12);
        assert_eq!(
            input::key_from_code("Enter").unwrap().2.as_deref(),
            Some("\r")
        );
        assert_eq!(input::key_from_code("Escape").unwrap().2, None);
        for unknown in [
            "Keyb", "KeyAB", "Digit10", "Numpad10", "NumpadA", "F0", "F13", "Hyper", "",
        ] {
            assert!(input::key_from_code(unknown).is_none(), "{unknown}");
        }
    }

    #[test]
    fn typing_presses_and_releases_each_character_then_answers() {
        let mut script = input::InputScript::default();
        let (reply, _rx) = common::rpc::RpcResultSender::channel();
        input::queue_typing(&mut script, "ab\n", reply, "typed".to_owned());
        assert_eq!(script.steps(), 3 * 2 + 1);
    }

    #[test]
    fn the_help_lists_the_options_under_their_own_heading() {
        use clap::CommandFactory;
        let mut command = crate::DecentralandArguments::command();
        // flattening the options' doc comment must not replace the program's
        assert_eq!(
            command.get_about().map(ToString::to_string).as_deref(),
            Some("Decentraland Bevy Explorer")
        );
        let help = command.render_help().to_string();
        let section = help
            .split("Automation:")
            .nth(1)
            .and_then(|rest| rest.split("\n\n").next())
            .expect("no Automation heading");
        assert!(section.contains("--automation-token <token>"), "{section}");
        assert!(section.contains("--automation-port <port>"), "{section}");
    }

    /// The tests below need the `remote` feature, which `default` and `headless` both turn on.
    #[cfg(feature = "remote")]
    mod server {
        use bevy::remote::http::DEFAULT_PORT;
        use clap::Parser;

        use super::*;
        use crate::DecentralandArguments;

        #[test]
        fn the_remote_console_needs_the_runs_token() {
            assert!(remote::authorize("s3cret", Some("s3cret")).is_ok());
            assert!(remote::authorize("s3cret", Some("guess")).is_err());
            assert!(remote::authorize("s3cret", None).is_err());
        }

        #[test]
        fn the_remote_server_has_only_the_consoles_methods() {
            let mut app = App::new();
            app.add_plugins(remote::ConsoleServerPlugin {
                port: DEFAULT_PORT,
                token: "s3cret".to_owned(),
            });
            let mut methods = app
                .world()
                .resource::<bevy::remote::RemoteMethods>()
                .methods();
            methods.sort();
            assert_eq!(methods, ["dcl/console", "dcl/console_result"]);
        }

        fn options(args: &[&str]) -> AutomationOptions {
            let args = ["decentra-bevy"].into_iter().chain(args.iter().copied());
            DecentralandArguments::try_parse_from(args)
                .unwrap()
                .automation
        }

        fn started(
            options: &AutomationOptions,
            env_token: Option<&str>,
            env_port: Option<&str>,
        ) -> Option<(u16, String)> {
            options
                .server_from(env_token.map(String::from), env_port.map(String::from))
                .map(|server| (server.port, server.token))
        }

        #[test]
        fn the_server_starts_only_with_a_token() {
            let none = options(&[]);
            assert_eq!(none, AutomationOptions::default());
            assert_eq!(started(&none, None, None), None);
            // a port alone starts nothing, and neither does an empty token
            assert_eq!(
                started(&options(&["--automation-port", "1"]), None, None),
                None
            );
            assert_eq!(
                started(&options(&["--automation-token", ""]), None, None),
                None
            );
            assert_eq!(started(&none, Some(""), None), None);

            let flagged = options(&["--automation-token", "s3cret"]);
            assert_eq!(
                started(&flagged, None, None),
                Some((DEFAULT_PORT, "s3cret".to_owned()))
            );
        }

        #[test]
        fn the_flags_win_over_the_environment() {
            let flagged = options(&["--automation-token", "flag", "--automation-port", "4000"]);
            assert_eq!(
                started(&flagged, Some("env"), Some("5000")),
                Some((4000, "flag".to_owned()))
            );

            let bare = options(&[]);
            assert_eq!(
                started(&bare, Some("env"), Some("5000")),
                Some((5000, "env".to_owned()))
            );
            // the token from the environment, the port from the flag
            let port = options(&["--automation-port", "4000"]);
            assert_eq!(
                started(&port, Some("env"), Some("5000")),
                Some((4000, "env".to_owned()))
            );
        }

        #[test]
        fn a_port_that_is_not_one_falls_back_to_the_default() {
            let flagged = options(&["--automation-token", "s3cret"]);
            for port in ["", "http", "70000", "-1"] {
                assert_eq!(
                    started(&flagged, None, Some(port)),
                    Some((DEFAULT_PORT, "s3cret".to_owned())),
                    "{port}"
                );
            }
            // on the command line it is a usage error instead
            assert!(DecentralandArguments::try_parse_from([
                "decentra-bevy",
                "--automation-port",
                "70000"
            ])
            .is_err());
        }
    }
}
