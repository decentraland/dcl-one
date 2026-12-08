use bevy::input::ButtonState;
use bevy::input::keyboard::{Key as BevyKey, KeyboardFocusLost, KeyboardInput};
use bevy::prelude::*;
use servo::{Code, Key, KeyState, KeyboardEvent, Location, Modifiers, NamedKey};

use crate::browsers::Browsers;
use crate::components::ServoWebviewUri;

pub(super) struct KeyboardPlugin;

impl Plugin for KeyboardPlugin {
    fn build(&self, app: &mut App) {
        app.init_resource::<TrackedModifiers>().add_systems(
            Update,
            send_key_event.run_if(on_event::<KeyboardInput>.or(on_event::<KeyboardFocusLost>)),
        );
    }
}

#[derive(Resource, Default)]
struct TrackedModifiers(bevy::platform::collections::HashSet<KeyCode>);

fn send_key_event(
    mut er: EventReader<KeyboardInput>,
    mut focus_lost: EventReader<KeyboardFocusLost>,
    mut tracked: ResMut<TrackedModifiers>,
    input: Res<ButtonInput<KeyCode>>,
    browsers: NonSend<Browsers>,
    webviews: Query<Entity, With<ServoWebviewUri>>,
) {
    if focus_lost.read().next().is_some() {
        tracked.0.clear();
    }
    for event in er.read() {
        if matches!(
            event.key_code,
            KeyCode::ShiftLeft
                | KeyCode::ShiftRight
                | KeyCode::ControlLeft
                | KeyCode::ControlRight
                | KeyCode::AltLeft
                | KeyCode::AltRight
                | KeyCode::SuperLeft
                | KeyCode::SuperRight
        ) {
            match event.state {
                ButtonState::Pressed => {
                    tracked.0.insert(event.key_code);
                }
                ButtonState::Released => {
                    tracked.0.remove(&event.key_code);
                }
            }
        }
        let modifiers = compute_modifiers(&input, &tracked.0);
        let key_event = to_servo_key_event(event, modifiers);
        for webview in webviews.iter() {
            browsers.send_key(&webview, key_event.clone());
        }
    }
}

fn compute_modifiers(
    input: &ButtonInput<KeyCode>,
    tracked: &bevy::platform::collections::HashSet<KeyCode>,
) -> Modifiers {
    let held =
        |a, b| input.pressed(a) || input.pressed(b) || tracked.contains(&a) || tracked.contains(&b);
    let mut m = Modifiers::empty();
    if held(KeyCode::ShiftLeft, KeyCode::ShiftRight) {
        m |= Modifiers::SHIFT;
    }
    if held(KeyCode::ControlLeft, KeyCode::ControlRight) {
        m |= Modifiers::CONTROL;
    }
    if held(KeyCode::AltLeft, KeyCode::AltRight) {
        m |= Modifiers::ALT;
    }
    if held(KeyCode::SuperLeft, KeyCode::SuperRight) {
        m |= Modifiers::META;
    }
    m
}

fn to_servo_key_event(event: &KeyboardInput, modifiers: Modifiers) -> KeyboardEvent {
    let state = match event.state {
        ButtonState::Pressed => KeyState::Down,
        ButtonState::Released => KeyState::Up,
    };
    let code = map_code(event.key_code);
    let key = map_key(&event.logical_key, event.text.as_deref());
    let location = match event.key_code {
        KeyCode::ShiftLeft | KeyCode::ControlLeft | KeyCode::AltLeft | KeyCode::SuperLeft => {
            Location::Left
        }
        KeyCode::ShiftRight | KeyCode::ControlRight | KeyCode::AltRight | KeyCode::SuperRight => {
            Location::Right
        }
        KeyCode::Numpad0
        | KeyCode::Numpad1
        | KeyCode::Numpad2
        | KeyCode::Numpad3
        | KeyCode::Numpad4
        | KeyCode::Numpad5
        | KeyCode::Numpad6
        | KeyCode::Numpad7
        | KeyCode::Numpad8
        | KeyCode::Numpad9
        | KeyCode::NumpadEnter => Location::Numpad,
        _ => Location::Standard,
    };
    KeyboardEvent::new_without_event(state, key, code, location, modifiers, event.repeat, false)
}

fn map_key(logical: &BevyKey, text: Option<&str>) -> Key {
    match logical {
        BevyKey::Character(s) => Key::Character(s.to_string()),
        BevyKey::Enter => Key::Named(NamedKey::Enter),
        BevyKey::Tab => Key::Named(NamedKey::Tab),
        BevyKey::Space => Key::Character(" ".to_string()),
        BevyKey::Backspace => Key::Named(NamedKey::Backspace),
        BevyKey::Delete => Key::Named(NamedKey::Delete),
        BevyKey::Escape => Key::Named(NamedKey::Escape),
        BevyKey::ArrowUp => Key::Named(NamedKey::ArrowUp),
        BevyKey::ArrowDown => Key::Named(NamedKey::ArrowDown),
        BevyKey::ArrowLeft => Key::Named(NamedKey::ArrowLeft),
        BevyKey::ArrowRight => Key::Named(NamedKey::ArrowRight),
        BevyKey::Home => Key::Named(NamedKey::Home),
        BevyKey::End => Key::Named(NamedKey::End),
        BevyKey::PageUp => Key::Named(NamedKey::PageUp),
        BevyKey::PageDown => Key::Named(NamedKey::PageDown),
        BevyKey::Shift => Key::Named(NamedKey::Shift),
        BevyKey::Control => Key::Named(NamedKey::Control),
        BevyKey::Alt => Key::Named(NamedKey::Alt),
        BevyKey::Super | BevyKey::Meta => Key::Named(NamedKey::Meta),
        BevyKey::CapsLock => Key::Named(NamedKey::CapsLock),
        BevyKey::F1 => Key::Named(NamedKey::F1),
        BevyKey::F2 => Key::Named(NamedKey::F2),
        BevyKey::F3 => Key::Named(NamedKey::F3),
        BevyKey::F4 => Key::Named(NamedKey::F4),
        BevyKey::F5 => Key::Named(NamedKey::F5),
        BevyKey::F6 => Key::Named(NamedKey::F6),
        BevyKey::F7 => Key::Named(NamedKey::F7),
        BevyKey::F8 => Key::Named(NamedKey::F8),
        BevyKey::F9 => Key::Named(NamedKey::F9),
        BevyKey::F10 => Key::Named(NamedKey::F10),
        BevyKey::F11 => Key::Named(NamedKey::F11),
        BevyKey::F12 => Key::Named(NamedKey::F12),
        _ => match text {
            Some(s) if !s.is_empty() => Key::Character(s.to_string()),
            _ => Key::Named(NamedKey::Unidentified),
        },
    }
}

fn map_code(code: KeyCode) -> Code {
    match code {
        KeyCode::KeyA => Code::KeyA,
        KeyCode::KeyB => Code::KeyB,
        KeyCode::KeyC => Code::KeyC,
        KeyCode::KeyD => Code::KeyD,
        KeyCode::KeyE => Code::KeyE,
        KeyCode::KeyF => Code::KeyF,
        KeyCode::KeyG => Code::KeyG,
        KeyCode::KeyH => Code::KeyH,
        KeyCode::KeyI => Code::KeyI,
        KeyCode::KeyJ => Code::KeyJ,
        KeyCode::KeyK => Code::KeyK,
        KeyCode::KeyL => Code::KeyL,
        KeyCode::KeyM => Code::KeyM,
        KeyCode::KeyN => Code::KeyN,
        KeyCode::KeyO => Code::KeyO,
        KeyCode::KeyP => Code::KeyP,
        KeyCode::KeyQ => Code::KeyQ,
        KeyCode::KeyR => Code::KeyR,
        KeyCode::KeyS => Code::KeyS,
        KeyCode::KeyT => Code::KeyT,
        KeyCode::KeyU => Code::KeyU,
        KeyCode::KeyV => Code::KeyV,
        KeyCode::KeyW => Code::KeyW,
        KeyCode::KeyX => Code::KeyX,
        KeyCode::KeyY => Code::KeyY,
        KeyCode::KeyZ => Code::KeyZ,
        KeyCode::Digit0 => Code::Digit0,
        KeyCode::Digit1 => Code::Digit1,
        KeyCode::Digit2 => Code::Digit2,
        KeyCode::Digit3 => Code::Digit3,
        KeyCode::Digit4 => Code::Digit4,
        KeyCode::Digit5 => Code::Digit5,
        KeyCode::Digit6 => Code::Digit6,
        KeyCode::Digit7 => Code::Digit7,
        KeyCode::Digit8 => Code::Digit8,
        KeyCode::Digit9 => Code::Digit9,
        KeyCode::Enter => Code::Enter,
        KeyCode::Escape => Code::Escape,
        KeyCode::Backspace => Code::Backspace,
        KeyCode::Tab => Code::Tab,
        KeyCode::Space => Code::Space,
        KeyCode::Minus => Code::Minus,
        KeyCode::Equal => Code::Equal,
        KeyCode::BracketLeft => Code::BracketLeft,
        KeyCode::BracketRight => Code::BracketRight,
        KeyCode::Backslash => Code::Backslash,
        KeyCode::Semicolon => Code::Semicolon,
        KeyCode::Quote => Code::Quote,
        KeyCode::Backquote => Code::Backquote,
        KeyCode::Comma => Code::Comma,
        KeyCode::Period => Code::Period,
        KeyCode::Slash => Code::Slash,
        KeyCode::Delete => Code::Delete,
        KeyCode::Home => Code::Home,
        KeyCode::End => Code::End,
        KeyCode::PageUp => Code::PageUp,
        KeyCode::PageDown => Code::PageDown,
        KeyCode::ArrowUp => Code::ArrowUp,
        KeyCode::ArrowDown => Code::ArrowDown,
        KeyCode::ArrowLeft => Code::ArrowLeft,
        KeyCode::ArrowRight => Code::ArrowRight,
        KeyCode::ShiftLeft => Code::ShiftLeft,
        KeyCode::ShiftRight => Code::ShiftRight,
        KeyCode::ControlLeft => Code::ControlLeft,
        KeyCode::ControlRight => Code::ControlRight,
        KeyCode::AltLeft => Code::AltLeft,
        KeyCode::AltRight => Code::AltRight,
        KeyCode::SuperLeft => Code::MetaLeft,
        KeyCode::SuperRight => Code::MetaRight,
        _ => Code::Unidentified,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_printable_and_named_keys_with_modifiers() {
        let mut input = ButtonInput::<KeyCode>::default();
        input.press(KeyCode::ShiftLeft);
        let tracked = bevy::platform::collections::HashSet::default();
        let mods = compute_modifiers(&input, &tracked);
        assert!(mods.contains(Modifiers::SHIFT));
        assert!(!mods.contains(Modifiers::CONTROL));

        let ev = to_servo_key_event(
            &KeyboardInput {
                key_code: KeyCode::Enter,
                logical_key: BevyKey::Enter,
                state: ButtonState::Pressed,
                text: None,
                repeat: false,
                window: Entity::PLACEHOLDER,
            },
            mods,
        );
        assert_eq!(ev.event.state, KeyState::Down);
        assert_eq!(ev.event.key, Key::Named(NamedKey::Enter));
        assert_eq!(ev.event.code, Code::Enter);
        assert_eq!(ev.event.location, Location::Standard);
    }
}
