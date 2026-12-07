use bevy::platform::time::Instant;

use super::prelude::*;
use crate::scene_storage;

pub const METHODS: &[&str] = &["Request"];
pub const SYNC: &[&str] = &[];

pub async fn call(state: Rc<RefCell<impl State>>, method: &str, request: &[u8]) -> Reply {
    match method {
        "Request" => {
            let request = decode::<proto::SceneStorageRequest>(request)?;
            let started = Instant::now();
            let asked = scene_storage::start_scene_storage(
                state.clone(),
                request.method,
                request.path,
                request.query,
                request.body,
                request.content_type,
            )
            .map_err(text)?;
            let answer = scene_storage::engine_answer(asked).await;
            scene_storage::count_storage_answer(&mut *state.borrow_mut(), started, &answer);
            Ok(proto::SceneStorageResponse {
                status: answer.status,
                body: answer.body,
                content_type: answer.content_type,
                error: answer.error,
            }
            .encode_to_vec())
        }
        _ => unreachable!("a method in METHODS and not here"),
    }
}
