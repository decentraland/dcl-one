//! A scene's allowance of HTTP requests, whichever engine runs the scene and on either
//! platform: the Fetch permission, the scene's slots and the server's deadline, the address a
//! request may name, the server's caps on a response, and what is counted of each. What sends
//! a permitted request is the host's (`http::HttpClient`), which holds to whatever its
//! platform alone can check: natively the addresses dialled and the redirects followed.

use std::{
    cell::{Cell, RefCell},
    future::Future,
    rc::{Rc, Weak},
    time::Duration,
};

use anyhow::anyhow;
use bevy::platform::time::Instant;
use common::rpc::{RpcCall, RpcResultSender};
use dcl_types::{interface::crdt_context::CrdtContext, RpcCalls, SceneResourceCounters};
use tokio::sync::Semaphore;

use crate::{
    http::{HttpClient, HttpRequest},
    State,
};

// DoS caps for the multi-tenant authoritative server, enforced only in is_server mode.
const SERVER_MAX_BODY_BYTES: u64 = 10 * 1024 * 1024;
const SERVER_MAX_ASSET_BYTES: u64 = 64 * 1024 * 1024;

/// The most a response's body may be, where there is a limit: on the server, and more for a
/// request that asked for a range.
pub fn server_body_cap(is_server: bool, range_request: bool) -> Option<u64> {
    is_server.then_some(if range_request {
        SERVER_MAX_ASSET_BYTES
    } else {
        SERVER_MAX_BODY_BYTES
    })
}

const MAX_CONCURRENT_FETCHES: usize = 5;
const SERVER_DEADLINE: Duration = Duration::from_secs(15);

/// A scene's requests in flight: five at once, each held from when it is sent until its
/// response is whole, and on the server within a deadline that starts when it is sent.
pub struct SceneRequestBudget {
    outstanding: Cell<u64>,
    slots: Semaphore,
    server_timeout: Option<Duration>,
}

/// A request that was not done within the server's deadline.
#[derive(Debug)]
pub struct DeadlinePassed;

impl SceneRequestBudget {
    pub fn for_scene(is_server: bool) -> Self {
        Self {
            outstanding: Cell::new(0),
            slots: Semaphore::new(MAX_CONCURRENT_FETCHES),
            server_timeout: is_server.then_some(SERVER_DEADLINE),
        }
    }

    pub fn outstanding(&self) -> u64 {
        self.outstanding.get()
    }

    pub fn track_call(&self) -> OutstandingCall<'_> {
        self.outstanding.set(self.outstanding.get() + 1);
        OutstandingCall(&self.outstanding)
    }

    pub async fn run<F: Future>(&self, request: F) -> Result<F::Output, DeadlinePassed> {
        let _slot = self.slots.acquire().await.expect("scene budget closed");
        match self.server_timeout {
            // (a timer that runs on either platform, which tokio's does not)
            Some(limit) => async_std::future::timeout(limit, request)
                .await
                .map_err(|_| DeadlinePassed),
            None => Ok(request.await),
        }
    }
}

pub struct OutstandingCall<'a>(&'a Cell<u64>);
impl Drop for OutstandingCall<'_> {
    fn drop(&mut self) {
        self.0.set(self.0.get() - 1);
    }
}

/// Counts Fetch calls waiting for permission, queued for a slot, or transferring.
pub fn outstanding_calls(state: &impl State) -> u64 {
    state
        .try_borrow::<Rc<SceneRequestBudget>>()
        .map_or(0, |budget| budget.outstanding())
}

/// A scene's request after the storage route (`common::storage_route`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutedRequest {
    /// The URL that is sent: the requested one, or where the route rewrote it to.
    pub url: String,
    /// The route rewrote it.
    pub rewritten: bool,
    /// The route rewrote it to an in-cluster http storage service, whose host this is: it goes
    /// through that service's own transport ([`StorageNetwork`]).
    pub in_cluster: Option<String>,
    /// It counts as a storage request.
    pub is_storage: bool,
}

/// The storage service and whether the scene's requests are routed, as the engine decided
/// (`CrdtContext::storage_route`).
pub(crate) fn storage_route_inputs(state: &impl State) -> (Option<String>, bool) {
    match state
        .try_borrow::<CrdtContext>()
        .and_then(|context| context.storage_route.as_ref())
    {
        Some(route) => (route.service.clone(), true),
        None => (None, false),
    }
}

/// Where a scene's request to `url` goes, as the engine signs it: on a native server whose
/// storage service is another origin, a request to a hardcoded storage host goes there with the
/// same path and query, or is refused with the error the scene receives.
pub fn route_request(state: &impl State, url: &str) -> Result<RoutedRequest, String> {
    let (storage, server) = storage_route_inputs(state);
    let Ok(parsed) = url::Url::parse(url) else {
        return Ok(RoutedRequest {
            url: url.to_owned(),
            rewritten: false,
            in_cluster: None,
            is_storage: false,
        });
    };
    let routed = common::storage_route::route_scene_request(storage.as_deref(), server, &parsed)
        .map_err(|why| format!("storage request refused: {why}"))?;
    Ok(RoutedRequest {
        rewritten: routed.rewritten.is_some(),
        in_cluster: routed.in_cluster,
        url: routed
            .rewritten
            .map_or_else(|| url.to_owned(), String::from),
        is_storage: routed.storage,
    })
}

/// What sends a scene's requests the route rewrote to an in-cluster storage service, for a
/// scene in a guest: put in its state by a native host whose server has one
/// (`in_cluster::network`). Only those requests go through it, and without it they are refused.
#[derive(Clone)]
pub struct StorageNetwork(pub HttpClient);

fn storage_network(state: &impl State) -> Option<HttpClient> {
    state
        .try_borrow::<StorageNetwork>()
        .map(|storage| storage.0.clone())
}

/// Routes a signed fetch's URL as the engine signs it. One the route refuses counts as a refused
/// fetch does in the scene's client.
pub fn route_signed_fetch(state: &RefCell<impl State>, url: &str) -> Result<RoutedRequest, String> {
    let routed = route_request(&*state.borrow(), url);
    if routed.is_err() {
        let mut state = state.borrow_mut();
        let counters = state.borrow_mut::<SceneResourceCounters>();
        count_started(counters, true);
        count_refused(counters);
    }
    routed
}

/// Counts a request the route refused, after [`count_started`] counted it as a storage request.
pub fn count_refused(counters: &mut SceneResourceCounters) {
    counters.fetch_failed += 1;
    counters.storage_failed += 1;
}

pub fn count_started(counters: &mut SceneResourceCounters, is_storage: bool) {
    counters.fetch_started += 1;
    if is_storage {
        counters.storage_requests += 1;
    }
}

/// `status` is `None` for a request that failed.
pub fn count_finished(
    counters: &mut SceneResourceCounters,
    status: Option<u16>,
    is_storage: bool,
    started: Instant,
) {
    counters.fetch_duration_us += started.elapsed().as_micros() as u64;
    match status {
        Some(status) => {
            counters.fetch_completed += 1;
            match status {
                200..=299 => counters.fetch_status_2xx += 1,
                300..=399 => counters.fetch_status_3xx += 1,
                400..=499 => counters.fetch_status_4xx += 1,
                500..=599 => counters.fetch_status_5xx += 1,
                _ => {}
            }
            if is_storage {
                counters.storage_completed += 1;
                if matches!(status, 401 | 403) {
                    counters.storage_unauthorized += 1;
                }
            }
        }
        None => {
            counters.fetch_failed += 1;
            if is_storage {
                counters.storage_failed += 1;
            }
        }
    }
}

/// Asks the engine whether the scene may fetch `url`, then sends it (`send`, given whether this
/// is the server and whether the scene may reach the local network) in one of the scene's
/// slots, within the server's deadline. The call counts as outstanding throughout.
pub async fn permitted<S: State, T, F>(
    state: &Rc<RefCell<S>>,
    url: String,
    send: impl FnOnce(bool, bool) -> F,
) -> Result<T, anyhow::Error>
where
    F: Future<Output = Result<T, anyhow::Error>>,
{
    let (budget, is_server, allow_private) = {
        let mut op_state = state.borrow_mut();
        let is_server = op_state.borrow::<CrdtContext>().is_server;
        let allow_private = allow_private_network(&*op_state);
        if op_state.try_borrow::<Rc<SceneRequestBudget>>().is_none() {
            op_state.put(Rc::new(SceneRequestBudget::for_scene(is_server)));
        }
        (
            op_state.borrow::<Rc<SceneRequestBudget>>().clone(),
            is_server,
            allow_private,
        )
    };
    let _call = budget.track_call();

    let origin = url::Url::parse(&url)
        .ok()
        .and_then(|url| common::util::prompt_origin(&url))
        .ok_or_else(|| anyhow!("fetch URL has no origin"))?;
    let (sx, rx) = RpcResultSender::channel();
    state
        .borrow_mut()
        .borrow_mut::<RpcCalls>()
        .push(RpcCall::RequestGenericPermission {
            ty: common::structs::PermissionType::Fetch,
            message: Some(origin),
            response: sx,
        })?;
    let permit = rx.await?;
    if !permit {
        anyhow::bail!("User denied fetch request");
    }

    budget
        .run(send(is_server, allow_private))
        .await
        .map_err(|_| anyhow!("fetch request timed out"))?
}

pub fn allow_private_network(state: &impl State) -> bool {
    // The renderer gives this sender only to its bundled HUD or an operator-selected
    // system scene. Hosted scenes never inherit that native privilege. No context fails
    // closed.
    state.try_borrow::<CrdtContext>().is_some_and(|context| {
        context.preview || (!context.is_server && state.has::<crate::SuperUserScene>())
    })
}

/// The scene's side of a request, for a scene in a guest: counted as a JavaScript scene's is,
/// asked of the engine as the Fetch permission, held to what its URL may name without
/// resolving it, then handed to `network` in one of the scene's slots and within the server's
/// deadline. The scene's state is held weakly: the client lives in it.
pub fn client<S: State + 'static>(state: Weak<RefCell<S>>, network: HttpClient) -> HttpClient {
    HttpClient::new(move |mut request: HttpRequest| {
        let state = state.clone();
        let network = network.clone();
        async move {
            let state = state.upgrade().ok_or("the scene has ended")?;
            let routed = route_request(&*state.borrow(), &request.url);
            let is_storage = routed.as_ref().map_or(true, |routed| routed.is_storage);
            count_started(
                state.borrow_mut().borrow_mut::<SceneResourceCounters>(),
                is_storage,
            );
            let routed = match routed {
                Ok(routed) => routed,
                Err(refused) => {
                    count_refused(state.borrow_mut().borrow_mut::<SceneResourceCounters>());
                    return Err(refused);
                }
            };
            // decided by the rewrite alone, never by the final URL
            let storage = storage_network(&*state.borrow());
            let network = match &routed.in_cluster {
                None => network,
                Some(_) => match storage {
                    Some(storage) => storage,
                    None => {
                        count_refused(state.borrow_mut().borrow_mut::<SceneResourceCounters>());
                        return Err(
                            "storage request refused: the storage service is unreachable"
                                .to_owned(),
                        );
                    }
                },
            };
            // the permission, the address check and the request see only the final URL
            let requested_url = std::mem::replace(&mut request.url, routed.url);
            let started = Instant::now();
            let url = request.url.clone();
            let result = permitted(&state, url, move |_, allow_private| async move {
                common::util::assert_public_literal(&request.url, allow_private)?;
                network.send(request).await.map_err(|error| anyhow!(error))
            })
            .await;
            let mut guard = state.borrow_mut();
            let counters = guard.borrow_mut::<SceneResourceCounters>();
            if let Ok(response) = &result {
                counters.fetch_bytes_down += response.body.len() as u64;
            }
            count_finished(
                counters,
                result.as_ref().ok().map(|response| response.status),
                is_storage,
                started,
            );
            // the scene sees the URL it asked for
            result
                .map(|mut response| {
                    if routed.rewritten {
                        response.url = requested_url.clone();
                    }
                    response
                })
                .map_err(|error| match routed.in_cluster {
                    // its transport names no URL: this one is the scene's
                    Some(_) => format!("{error} for url ({requested_url})"),
                    None => error.to_string(),
                })
        }
    })
}

#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) mod storage_route_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use futures_lite::future::{pending, poll_once, ready, zip};

    // Forty requests of one scene, none of which ends.
    async fn saturate(budget: &SceneRequestBudget, sends: &Cell<usize>) {
        let one = || async {
            let _call = budget.track_call();
            budget
                .run(async {
                    sends.set(sends.get() + 1);
                    pending::<()>().await;
                })
                .await
                .unwrap();
        };
        let mut all: std::pin::Pin<Box<dyn Future<Output = ()> + '_>> = Box::pin(ready(()));
        for _ in 0..40 {
            all = Box::pin(async move {
                zip(all, one()).await;
            });
        }
        all.await
    }

    #[tokio::test]
    async fn busy_scenes_keep_their_own_capacity() {
        for is_server in [false, true] {
            let a = SceneRequestBudget::for_scene(is_server);
            let b = SceneRequestBudget::for_scene(is_server);
            let sends_a = Cell::new(0);
            let sends_b = Cell::new(0);
            let mut busy_a = Box::pin(saturate(&a, &sends_a));
            let mut busy_b = Box::pin(saturate(&b, &sends_b));
            assert!(poll_once(&mut busy_a).await.is_none());
            assert!(poll_once(&mut busy_b).await.is_none());
            assert_eq!((sends_a.get(), sends_b.get()), (5, 5));
            assert_eq!((a.outstanding(), b.outstanding()), (40, 40));

            drop(busy_a);
            assert_eq!(a.outstanding(), 0);
            assert!(a.run(ready(())).await.is_ok());
            assert_eq!(b.outstanding(), 40);
        }
    }

    #[tokio::test]
    async fn server_deadline_starts_only_after_admission() {
        let mut scene = SceneRequestBudget::for_scene(true);
        *scene.server_timeout.as_mut().unwrap() = Duration::from_millis(20);
        let _four_slots = scene.slots.acquire_many(4).await.unwrap();
        let last_slot = scene.slots.acquire().await.unwrap();
        let started = Cell::new(false);
        let mut queued = Box::pin(scene.run(async {
            started.set(true);
            pending::<()>().await
        }));
        let mut next = Box::pin(scene.run(ready(())));
        assert!(poll_once(&mut queued).await.is_none());
        assert!(poll_once(&mut next).await.is_none());
        async_std::task::sleep(Duration::from_millis(50)).await;
        assert!(poll_once(&mut queued).await.is_none());
        assert!(!started.get());
        drop(last_slot);
        assert!(
            poll_once(&mut next).await.is_none(),
            "oldest waiter owns the slot"
        );
        assert!(poll_once(&mut queued).await.is_none());
        assert!(started.get());
        assert!(queued.await.is_err());
        assert!(next.await.is_ok());
    }
}
