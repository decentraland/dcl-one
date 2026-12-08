use bevy::platform::time::Instant;
use common::rpc::{
    SceneStorageError, SceneStorageFailure, SceneStorageOp, SceneStorageReply, SceneStorageValue,
};

use super::prelude::*;
use crate::{request_policy, scene_storage};

// in the protocol's rpc order; append only
pub const METHODS: &[&str] = &[
    "Request",
    "GetValue",
    "SetValue",
    "DeleteValue",
    "ListValues",
    "GetEnv",
];
pub const SYNC: &[&str] = &[];

pub async fn call(state: Rc<RefCell<impl State>>, method: &str, request: &[u8]) -> Reply {
    match method {
        "Request" => {
            let request = decode::<proto::SceneStorageRequest>(request)?;
            let started = Instant::now();
            let answer = request_policy::engine_sent(&state, || {
                scene_storage::start_scene_storage(
                    state.clone(),
                    request.method,
                    request.path,
                    request.query,
                    request.body,
                    request.content_type,
                )
                .map(scene_storage::engine_answer)
            })
            .await
            .map_err(text)?;
            scene_storage::count_storage_answer(&mut *state.borrow_mut(), started, &answer);
            Ok(proto::SceneStorageResponse {
                status: answer.status,
                body: answer.body,
                content_type: answer.content_type,
                error: answer.error,
            }
            .encode_to_vec())
        }
        _ => typed(state, method, request).await,
    }
}

/// A typed operation: queued as `Request` is, its reply read into the method's response.
async fn typed(state: Rc<RefCell<impl State>>, method: &str, request: &[u8]) -> Reply {
    let op = match method {
        "GetValue" => {
            let request = decode::<proto::GetValueRequest>(request)?;
            SceneStorageOp::GetValue {
                key: request.key,
                player: request.player,
            }
        }
        "SetValue" => {
            let request = decode::<proto::SetValueRequest>(request)?;
            SceneStorageOp::SetValue {
                key: request.key,
                value_json: request.value_json,
                player: request.player,
            }
        }
        "DeleteValue" => {
            let request = decode::<proto::DeleteValueRequest>(request)?;
            SceneStorageOp::DeleteValue {
                key: request.key,
                player: request.player,
            }
        }
        "ListValues" => {
            let request = decode::<proto::ListValuesRequest>(request)?;
            SceneStorageOp::ListValues {
                prefix: request.prefix,
                limit: request.limit,
                offset: request.offset,
                player: request.player,
            }
        }
        "GetEnv" => {
            let request = decode::<proto::GetEnvRequest>(request)?;
            SceneStorageOp::GetEnv { key: request.key }
        }
        _ => unreachable!("a method in METHODS and not here"),
    };
    let started = Instant::now();
    let reply = request_policy::engine_sent(&state, || {
        scene_storage::start_scene_storage_typed(state.clone(), op)
            .map(scene_storage::engine_reply)
    })
    .await
    .map_err(text)?;
    scene_storage::count_storage_reply(&mut *state.borrow_mut(), started, &reply);
    Ok(response(method, reply))
}

/// The method's response message for the engine's reply.
fn response(method: &str, reply: SceneStorageReply) -> Vec<u8> {
    // a failure, or a value of another operation's kind, which the engine never answers
    let failed = |result: Result<SceneStorageValue, SceneStorageFailure>| {
        let failure = result.err().unwrap_or_else(|| {
            SceneStorageFailure::new(
                SceneStorageError::Network,
                None,
                "the engine gave an unexpected answer",
            )
        });
        Some(proto::SceneStorageFailure {
            error: failure.error,
            status: failure.status,
            message: failure.message,
        })
    };
    match (method, reply.result) {
        ("GetValue", Ok(SceneStorageValue::Value(value_json))) => proto::GetValueResponse {
            value_json,
            failure: None,
        }
        .encode_to_vec(),
        ("GetValue", result) => proto::GetValueResponse {
            value_json: None,
            failure: failed(result),
        }
        .encode_to_vec(),
        ("SetValue" | "DeleteValue", Ok(SceneStorageValue::Written)) => {
            proto::WriteValueResponse { failure: None }.encode_to_vec()
        }
        ("SetValue" | "DeleteValue", result) => proto::WriteValueResponse {
            failure: failed(result),
        }
        .encode_to_vec(),
        (
            "ListValues",
            Ok(SceneStorageValue::Values {
                values,
                offset,
                total,
            }),
        ) => proto::ListValuesResponse {
            values: values
                .into_iter()
                .map(|(key, value_json)| proto::StoredValue { key, value_json })
                .collect(),
            offset,
            total,
            failure: None,
        }
        .encode_to_vec(),
        ("ListValues", result) => proto::ListValuesResponse {
            failure: failed(result),
            ..Default::default()
        }
        .encode_to_vec(),
        ("GetEnv", Ok(SceneStorageValue::Env(value))) => proto::GetEnvResponse {
            value,
            failure: None,
        }
        .encode_to_vec(),
        ("GetEnv", result) => proto::GetEnvResponse {
            value: None,
            failure: failed(result),
        }
        .encode_to_vec(),
        _ => unreachable!("a method in METHODS and not here"),
    }
}


#[cfg(test)]
pub(super) mod tests {
    use std::{future::Future, pin::Pin};

    use common::rpc::{RpcCall, SceneStorageAnswer};
    use dcl_types::{interface::crdt_context::CrdtContext, RpcCalls, SceneResourceCounters};
    use futures_lite::future::{pending, poll_once};

    use super::*;
    use crate::{request_policy::outstanding_calls, test_state::TestState};

    pub(crate) fn server_scene() -> Rc<RefCell<TestState>> {
        let mut state = TestState::default();
        state.put(CrdtContext::new(
            dcl_types::SceneId::DUMMY,
            Default::default(),
            Default::default(),
            false,
            false,
            true,
        ));
        state.put(RpcCalls::default());
        state.put(SceneResourceCounters::default());
        Rc::new(RefCell::new(state))
    }

    /// The calls the scene has queued for the engine since the last drain.
    pub(crate) fn drain(state: &Rc<RefCell<TestState>>) -> Vec<RpcCall> {
        let calls = state.borrow_mut().take::<RpcCalls>();
        state.borrow_mut().put(RpcCalls::default());
        calls.into_iter().collect()
    }

    type Pending = Pin<Box<dyn Future<Output = Reply>>>;

    fn storage_request(state: &Rc<RefCell<TestState>>) -> Pending {
        let request = proto::SceneStorageRequest {
            method: "GET".into(),
            path: "/values/k".into(),
            ..Default::default()
        }
        .encode_to_vec();
        let state = state.clone();
        Box::pin(async move { call(state, "Request", &request).await })
    }

    fn answer_storage(call: RpcCall) {
        let RpcCall::SceneStorage(request) = call else {
            panic!("a storage request")
        };
        request
            .response
            .send(SceneStorageAnswer::answered(200, b"v".to_vec(), None));
    }

    // (RpcResultSender::send blocks, so not on a tokio runtime)
    #[test]
    fn a_sixth_storage_request_waits_for_a_slot_and_then_succeeds() {
        futures_lite::future::block_on(a_sixth_storage_request_waits_for_a_slot_and_then_succeeds_body())
    }

    async fn a_sixth_storage_request_waits_for_a_slot_and_then_succeeds_body() {
        let state = server_scene();
        let mut requests: Vec<Pending> = (0..6).map(|_| storage_request(&state)).collect();
        for request in &mut requests {
            assert!(poll_once(request).await.is_none());
        }
        // five reach the engine; the sixth is not refused, it waits, counted as outstanding
        let mut sent = drain(&state);
        assert_eq!(sent.len(), 5);
        assert_eq!(outstanding_calls(&*state.borrow()), 6);

        // waiting costs it nothing: the engine's deadline starts when the engine gets it
        async_std::task::sleep(std::time::Duration::from_millis(30)).await;
        let mut sixth = requests.pop().unwrap();
        assert!(poll_once(&mut sixth).await.is_none());
        assert!(drain(&state).is_empty());

        answer_storage(sent.remove(0));
        let first = requests.remove(0).await.unwrap();
        assert_eq!(
            proto::SceneStorageResponse::decode(first.as_slice())
                .unwrap()
                .status,
            Some(200)
        );
        assert!(poll_once(&mut sixth).await.is_none());
        let mut sent_sixth = drain(&state);
        assert_eq!(sent_sixth.len(), 1);
        answer_storage(sent_sixth.remove(0));
        let response = proto::SceneStorageResponse::decode(sixth.await.unwrap().as_slice()).unwrap();
        assert_eq!((response.status, response.error), (Some(200), None));
        assert_eq!(outstanding_calls(&*state.borrow()), 4);
    }

    // (RpcResultSender::send blocks, so not on a tokio runtime)
    #[test]
    fn storage_requests_and_fetches_share_the_scenes_slots() {
        futures_lite::future::block_on(storage_requests_and_fetches_share_the_scenes_slots_body())
    }

    async fn storage_requests_and_fetches_share_the_scenes_slots_body() {
        let state = server_scene();
        let sends = std::cell::Cell::new(0);
        let fetch = || {
            let state = state.clone();
            let sends = &sends;
            Box::pin(async move {
                crate::request_policy::permitted(
                    &state,
                    "https://example.com/".into(),
                    |_, _| async move {
                        sends.set(sends.get() + 1);
                        pending::<Result<(), anyhow::Error>>().await
                    },
                )
                .await
            })
        };
        let permit = |state: &Rc<RefCell<TestState>>| {
            for call in drain(state) {
                let RpcCall::RequestGenericPermission { response, .. } = call else {
                    panic!("a fetch permission")
                };
                response.send(true);
            }
        };

        // four fetches and a storage request fill the five slots
        let mut fetches: Vec<_> = (0..4).map(|_| fetch()).collect();
        for fetch in &mut fetches {
            assert!(poll_once(fetch).await.is_none());
        }
        permit(&state);
        for fetch in &mut fetches {
            assert!(poll_once(fetch).await.is_none());
        }
        assert_eq!(sends.get(), 4);
        let mut storage = storage_request(&state);
        assert!(poll_once(&mut storage).await.is_none());
        let mut sent = drain(&state);
        assert_eq!(sent.len(), 1);

        // so a fifth fetch and a second storage request wait
        let mut fifth = fetch();
        assert!(poll_once(&mut fifth).await.is_none());
        permit(&state);
        assert!(poll_once(&mut fifth).await.is_none());
        let mut second = storage_request(&state);
        assert!(poll_once(&mut second).await.is_none());
        assert_eq!((sends.get(), drain(&state).len()), (4, 0));
        assert_eq!(outstanding_calls(&*state.borrow()), 7);

        // the storage request's answer frees its slot for the fetch queued first
        answer_storage(sent.remove(0));
        assert!(storage.await.is_ok());
        assert!(poll_once(&mut fifth).await.is_none());
        assert!(poll_once(&mut second).await.is_none());
        assert_eq!((sends.get(), drain(&state).len()), (5, 0));

        // and a fetch's end frees one for the storage request
        drop(fetches.pop());
        assert!(poll_once(&mut second).await.is_none());
        assert_eq!(drain(&state).len(), 1);
    }

    /// Calls `method` with `request`, answers the operation it queues with `reply`, and gives the
    /// operation and the response.
    fn round_trip(method: &str, request: Vec<u8>, reply: SceneStorageReply) -> (SceneStorageOp, Vec<u8>) {
        futures_lite::future::block_on(async {
            let state = server_scene();
            let mut pending: Pending = {
                let (state, method) = (state.clone(), method.to_owned());
                Box::pin(async move { call(state, &method, &request).await })
            };
            assert!(poll_once(&mut pending).await.is_none());
            let mut sent = drain(&state);
            assert_eq!(sent.len(), 1);
            let RpcCall::SceneStorageTyped(call) = sent.remove(0) else {
                panic!("a storage operation")
            };
            call.response.send(reply);
            (call.op, pending.await.unwrap())
        })
    }

    fn answered(result: Result<SceneStorageValue, SceneStorageFailure>) -> SceneStorageReply {
        SceneStorageReply {
            status: Some(200),
            received: 0,
            result,
        }
    }

    fn failure(error: SceneStorageError, status: Option<u32>) -> SceneStorageFailure {
        SceneStorageFailure::new(error, status, "why")
    }

    #[test]
    fn each_method_queues_its_operation_and_answers_its_response() {
        let player = Some("0xAb".to_owned());
        let (op, response) = round_trip(
            "GetValue",
            proto::GetValueRequest {
                key: "k".into(),
                player: player.clone(),
            }
            .encode_to_vec(),
            answered(Ok(SceneStorageValue::Value(Some("null".into())))),
        );
        assert_eq!(
            op,
            SceneStorageOp::GetValue {
                key: "k".into(),
                player: player.clone()
            }
        );
        let response = proto::GetValueResponse::decode(response.as_slice()).unwrap();
        assert_eq!((response.value_json.as_deref(), response.failure), (Some("null"), None));

        let (op, response) = round_trip(
            "SetValue",
            proto::SetValueRequest {
                key: "k".into(),
                value_json: "[1]".into(),
                player: None,
            }
            .encode_to_vec(),
            answered(Ok(SceneStorageValue::Written)),
        );
        assert_eq!(
            op,
            SceneStorageOp::SetValue {
                key: "k".into(),
                value_json: "[1]".into(),
                player: None
            }
        );
        assert_eq!(
            proto::WriteValueResponse::decode(response.as_slice()).unwrap(),
            proto::WriteValueResponse { failure: None }
        );

        let (op, response) = round_trip(
            "DeleteValue",
            proto::DeleteValueRequest {
                key: "k".into(),
                player: player.clone(),
            }
            .encode_to_vec(),
            answered(Err(failure(SceneStorageError::Service, Some(404)))),
        );
        assert_eq!(
            op,
            SceneStorageOp::DeleteValue {
                key: "k".into(),
                player: player.clone()
            }
        );
        let failed = proto::WriteValueResponse::decode(response.as_slice())
            .unwrap()
            .failure
            .unwrap();
        assert_eq!(
            (failed.error, failed.status, failed.message.as_deref()),
            (SceneStorageError::Service as i32, Some(404), Some("why"))
        );

        let (op, response) = round_trip(
            "ListValues",
            proto::ListValuesRequest {
                prefix: Some("a/".into()),
                limit: Some(2),
                offset: Some(4),
                player: None,
            }
            .encode_to_vec(),
            answered(Ok(SceneStorageValue::Values {
                values: vec![("a/b".into(), "{\"x\":1}".into())],
                offset: 4,
                total: 5,
            })),
        );
        assert_eq!(
            op,
            SceneStorageOp::ListValues {
                prefix: Some("a/".into()),
                limit: Some(2),
                offset: Some(4),
                player: None
            }
        );
        let listed = proto::ListValuesResponse::decode(response.as_slice()).unwrap();
        assert_eq!(
            listed,
            proto::ListValuesResponse {
                values: vec![proto::StoredValue {
                    key: "a/b".into(),
                    value_json: "{\"x\":1}".into()
                }],
                offset: 4,
                total: 5,
                failure: None,
            }
        );

        let (op, response) = round_trip(
            "GetEnv",
            proto::GetEnvRequest { key: "K".into() }.encode_to_vec(),
            answered(Ok(SceneStorageValue::Env(None))),
        );
        assert_eq!(op, SceneStorageOp::GetEnv { key: "K".into() });
        assert_eq!(
            proto::GetEnvResponse::decode(response.as_slice()).unwrap(),
            proto::GetEnvResponse {
                value: None,
                failure: None
            }
        );
    }

    #[test]
    fn a_failure_or_another_operations_value_is_the_methods_failure() {
        let (_, response) = round_trip(
            "ListValues",
            proto::ListValuesRequest::default().encode_to_vec(),
            answered(Err(failure(SceneStorageError::RateLimited, Some(429)))),
        );
        let listed = proto::ListValuesResponse::decode(response.as_slice()).unwrap();
        assert!(listed.values.is_empty());
        assert_eq!(
            listed.failure.map(|f| (f.error, f.status)),
            Some((SceneStorageError::RateLimited as i32, Some(429)))
        );

        let (_, response) = round_trip(
            "GetEnv",
            proto::GetEnvRequest { key: "K".into() }.encode_to_vec(),
            answered(Ok(SceneStorageValue::Written)),
        );
        let env = proto::GetEnvResponse::decode(response.as_slice()).unwrap();
        assert_eq!(
            (env.value, env.failure.map(|f| f.error)),
            (None, Some(SceneStorageError::Network as i32))
        );
    }

    #[test]
    fn an_operation_the_engine_drops_is_a_network_failure_and_counts_as_failed() {
        futures_lite::future::block_on(async {
            let state = server_scene();
            let mut pending: Pending = {
                let state = state.clone();
                let request = proto::GetEnvRequest { key: "K".into() }.encode_to_vec();
                Box::pin(async move { call(state, "GetEnv", &request).await })
            };
            assert!(poll_once(&mut pending).await.is_none());
            drop(drain(&state));
            let env = proto::GetEnvResponse::decode(pending.await.unwrap().as_slice()).unwrap();
            assert_eq!(
                env.failure.map(|f| f.error),
                Some(SceneStorageError::Network as i32)
            );
            let state = state.borrow();
            let counters = state.borrow::<SceneResourceCounters>();
            assert_eq!(
                (counters.storage_requests, counters.storage_failed),
                (1, 1)
            );
        })
    }
}
