use async_channel::{Receiver, Sender};
use bevy::prelude::*;
use bevy::window::SystemCursorIcon;
use bevy::winit::cursor::CursorIcon;
use servo::Cursor;

pub(super) struct SystemCursorIconPlugin;

impl Plugin for SystemCursorIconPlugin {
    fn build(&self, app: &mut App) {
        let (tx, rx) = async_channel::unbounded();
        app.insert_resource(SystemCursorIconSender(tx))
            .insert_resource(SystemCursorIconReceiver(rx))
            .add_systems(Update, update_cursor_icon);
    }
}

#[derive(Resource, Debug, Clone)]
pub(crate) struct SystemCursorIconSender(pub Sender<SystemCursorIcon>);

#[derive(Resource, Debug)]
struct SystemCursorIconReceiver(Receiver<SystemCursorIcon>);

fn update_cursor_icon(
    mut commands: Commands,
    cursor_icon_receiver: Res<SystemCursorIconReceiver>,
    windows: Query<Entity, With<Window>>,
) {
    while let Ok(cursor_icon) = cursor_icon_receiver.0.try_recv() {
        for window in windows.iter() {
            commands
                .entity(window)
                .try_insert(CursorIcon::System(cursor_icon));
        }
    }
}

pub(crate) fn map_cursor(cursor: Cursor) -> SystemCursorIcon {
    match cursor {
        Cursor::Default | Cursor::None => SystemCursorIcon::Default,
        Cursor::Pointer => SystemCursorIcon::Pointer,
        Cursor::ContextMenu => SystemCursorIcon::ContextMenu,
        Cursor::Help => SystemCursorIcon::Help,
        Cursor::Progress => SystemCursorIcon::Progress,
        Cursor::Wait => SystemCursorIcon::Wait,
        Cursor::Cell => SystemCursorIcon::Cell,
        Cursor::Crosshair => SystemCursorIcon::Crosshair,
        Cursor::Text => SystemCursorIcon::Text,
        Cursor::VerticalText => SystemCursorIcon::VerticalText,
        Cursor::Alias => SystemCursorIcon::Alias,
        Cursor::Copy => SystemCursorIcon::Copy,
        Cursor::Move => SystemCursorIcon::Move,
        Cursor::NoDrop => SystemCursorIcon::NoDrop,
        Cursor::NotAllowed => SystemCursorIcon::NotAllowed,
        Cursor::Grab => SystemCursorIcon::Grab,
        Cursor::Grabbing => SystemCursorIcon::Grabbing,
        Cursor::EResize => SystemCursorIcon::EResize,
        Cursor::NResize => SystemCursorIcon::NResize,
        Cursor::NeResize => SystemCursorIcon::NeResize,
        Cursor::NwResize => SystemCursorIcon::NwResize,
        Cursor::SResize => SystemCursorIcon::SResize,
        Cursor::SeResize => SystemCursorIcon::SeResize,
        Cursor::SwResize => SystemCursorIcon::SwResize,
        Cursor::WResize => SystemCursorIcon::WResize,
        Cursor::EwResize => SystemCursorIcon::EwResize,
        Cursor::NsResize => SystemCursorIcon::NsResize,
        Cursor::NeswResize => SystemCursorIcon::NeswResize,
        Cursor::NwseResize => SystemCursorIcon::NwseResize,
        Cursor::ColResize => SystemCursorIcon::ColResize,
        Cursor::RowResize => SystemCursorIcon::RowResize,
        Cursor::AllScroll => SystemCursorIcon::AllScroll,
        Cursor::ZoomIn => SystemCursorIcon::ZoomIn,
        Cursor::ZoomOut => SystemCursorIcon::ZoomOut,
    }
}
