//! What sends the requests of a scene in a wasm guest on native
//! (`dcl_js::http`), once `dcl_js::request_policy` has permitted them: what `op_fetch` and
//! `op_fetch_send` do for a JavaScript scene, through the same functions, with the response
//! buffered whole.

use std::cell::OnceCell;

use dcl_js::{
    http::{HttpClient, HttpRequest},
    State,
};
use dcl_types::interface::crdt_context::CrdtContext;

use super::transport::{allow_private_network, build_scene_client, send_buffered};

/// What sends a permitted request: the client a JavaScript scene's requests go through (the
/// resolver that only dials public addresses, the redirect policy, the connect timeout), the
/// address check before anything is sent, and the server's caps on the body. The scene's
/// network allowance is fixed for its life, so it is read once.
pub(crate) fn network(state: &impl State) -> HttpClient {
    let is_server = state.borrow::<CrdtContext>().is_server;
    let allow_private = allow_private_network(state);
    // built at the first request, as a JavaScript scene's is
    let client = OnceCell::new();
    HttpClient::new(move |request: HttpRequest| {
        let client = client
            .get_or_init(|| build_scene_client(allow_private, is_server))
            .clone();
        let check = move |url: String| async move {
            common::util::assert_public_url(&url, allow_private).await
        };
        async move {
            send_buffered(&client, request, is_server, check, true)
                .await
                .map_err(|error| error.to_string())
        }
    })
}
