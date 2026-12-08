use std::marker::PhantomData;

use async_channel::{Receiver, Sender};
use bevy::prelude::*;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::browsers::Browsers;

#[derive(Debug, Clone)]
pub(crate) struct IpcEventRaw {
    pub webview: Entity,
    pub payload: String,
}

/// Host -> Page event delivered to `window.cef.listen(id, cb)`.
#[derive(Default, Reflect, Debug, Clone, Serialize, Deserialize, Event)]
#[reflect(Default, Serialize, Deserialize)]
pub struct HostEmitEvent {
    pub id: String,
    pub payload: String,
}

/// Page -> Host event deserialized from `window.cef.emit(obj)` payloads.
pub struct JsEmitEventPlugin<E: Event + DeserializeOwned>(PhantomData<E>);

impl<E: Event + DeserializeOwned> Default for JsEmitEventPlugin<E> {
    fn default() -> Self {
        Self(PhantomData)
    }
}

impl<E: Event + DeserializeOwned> Plugin for JsEmitEventPlugin<E> {
    fn build(&self, app: &mut App) {
        app.add_systems(Update, receive_events::<E>);
    }
}

fn receive_events<E: Event + DeserializeOwned>(
    mut commands: Commands,
    receiver: Res<IpcEventRawReceiver>,
) {
    while let Ok(event) = receiver.0.try_recv() {
        if let Ok(payload) = serde_json::from_str::<E>(&event.payload) {
            commands.entity(event.webview).trigger(payload);
        }
    }
}

#[derive(Resource)]
pub(crate) struct IpcEventRawSender(pub Sender<IpcEventRaw>);

#[derive(Resource)]
pub(crate) struct IpcEventRawReceiver(pub Receiver<IpcEventRaw>);

pub(crate) struct IpcPlugin;

impl Plugin for IpcPlugin {
    fn build(&self, app: &mut App) {
        let (tx, rx) = async_channel::unbounded();
        app.insert_resource(IpcEventRawSender(tx))
            .insert_resource(IpcEventRawReceiver(rx))
            .register_type::<HostEmitEvent>()
            .add_observer(host_emit);
    }
}

fn host_emit(trigger: Trigger<HostEmitEvent>, browsers: NonSend<Browsers>) {
    browsers.emit_event(&trigger.target(), &trigger.id, &trigger.payload);
}
