pub mod adaption_layer_helper;
pub mod comms;
pub mod comms_api;
pub mod engine;
pub mod ethereum_controller;
pub mod events;
pub mod player;
pub mod portables;
pub mod restricted_actions;
pub mod runtime;
pub mod scene_credits;
pub mod system_api;
pub mod testing;
pub mod user_identity;

/// Byte payloads for an op's result: buffers, or number arrays with `DCL_SCENE_BINARY_OPS=0`.
#[derive(serde::Serialize)]
#[serde(untagged)]
pub(crate) enum Payload {
    Buffer(deno_core::ToJsBuffer),
    Numbers(Vec<u8>),
}

pub(crate) fn payloads(items: Vec<Vec<u8>>) -> Vec<Payload> {
    static BUFFERS: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    let buffers = common::util::cached_env_switch(&BUFFERS, "DCL_SCENE_BINARY_OPS");
    items
        .into_iter()
        .map(|item| {
            if buffers {
                Payload::Buffer(item.into())
            } else {
                Payload::Numbers(item)
            }
        })
        .collect()
}
