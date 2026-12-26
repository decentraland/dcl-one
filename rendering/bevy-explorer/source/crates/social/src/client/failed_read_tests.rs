//! What the client keeps when the social service cannot answer a read.

use std::{
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
};

use bevy::{ecs::system::RunSystemOnce, prelude::*, tasks::IoTaskPool};
use common::{base_domain, rpc::RpcResultSender};
use dcl_rpc::{
    rpc_protocol::RemoteError,
    server::RpcServer,
    service_module_definition::ServiceModuleDefinition,
    transports::{Transport, TransportError, TransportMessage},
};
use system_bridge::SystemApi;

use super::*;
use crate::{handle_social_requests, SocialClient};

const FRIEND: &str = "0x00000000000000000000000000000000000000f1";
const BLOCKED: &str = "0x00000000000000000000000000000000000000b1";
const BLOCKED_BY: &str = "0x00000000000000000000000000000000000000b2";
const REQUESTER: &str = "0x00000000000000000000000000000000000000c1";

const FRIENDS: &str = "GetFriends";
const RECEIVED: &str = "GetPendingFriendshipRequests";
const SENT: &str = "GetSentFriendshipRequests";
const BLOCKS: &str = "GetBlockingStatus";
const SETTINGS: &str = "GetSocialSettings";

/// The service's encoded answer to each read. A read that is not here answers an RPC error.
type Answers = HashMap<&'static str, Vec<u8>>;

/// One length-delimited field of an encoded message.
fn field(number: u8, bytes: &[u8]) -> Vec<u8> {
    [&[number << 3 | 2, bytes.len() as u8], bytes].concat()
}

fn all_answers() -> Answers {
    let friends = field(1, &field(1, FRIEND.as_bytes()));
    let requests = field(1, &field(1, &field(1, &field(1, REQUESTER.as_bytes()))));
    let blocks = [
        field(1, BLOCKED.as_bytes()),
        field(2, BLOCKED_BY.as_bytes()),
    ];
    HashMap::from_iter([
        (FRIENDS, friends),
        (RECEIVED, requests.clone()),
        (SENT, requests),
        (BLOCKS, blocks.concat()),
        (SETTINGS, vec![]),
    ])
}

/// The service's end of a socket. [`pump`] moves its messages.
struct ServerSocket {
    received: tokio::sync::Mutex<UnboundedReceiver<Vec<u8>>>,
    to_send: UnboundedSender<Vec<u8>>,
}

#[async_trait::async_trait]
impl Transport for ServerSocket {
    async fn receive(&self) -> Result<TransportMessage, TransportError> {
        let message = self.received.lock().await.recv().await;
        message.ok_or(TransportError::Closed)
    }

    async fn send(&self, message: TransportMessage) -> Result<(), TransportError> {
        let sent = self.to_send.send(message);
        sent.map_err(|_| TransportError::Closed)
    }

    async fn close(&self) {}
}

/// Carries messages both ways until the client closes the socket.
fn pump(
    mut socket: tungstenite::WebSocket<TcpStream>,
    received: UnboundedSender<Vec<u8>>,
    mut to_send: UnboundedReceiver<Vec<u8>>,
) {
    use std::io::ErrorKind::{TimedOut, WouldBlock};
    // a read with nothing to read ends soon, to let the answers out
    let turn = Some(Duration::from_millis(1));
    socket.get_ref().set_read_timeout(turn).unwrap();
    loop {
        while let Ok(message) = to_send.try_recv() {
            if socket.send(tungstenite::Message::Binary(message)).is_err() {
                return;
            }
        }
        match socket.read() {
            Ok(tungstenite::Message::Binary(message)) => received.send(message).unwrap(),
            Ok(_) => (),
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), WouldBlock | TimedOut) => (),
            Err(_) => return,
        }
    }
}

/// Points the client at a service of these answers. It serves one connection at a time, so the
/// next one also shows that the client closed the one before.
fn start_service(answers: Arc<Mutex<Answers>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    base_domain::set_services([(base_domain::Service::SocialRpc, url.as_str())]).unwrap();

    let mut server = RpcServer::create(answers);
    server.set_module_registrator_handler(|port| {
        let mut service = ServiceModuleDefinition::<Arc<Mutex<Answers>>>::new();
        for read in [FRIENDS, RECEIVED, SENT, BLOCKS, SETTINGS] {
            service.add_unary(read, move |_, context| {
                let answer = context.server_context.lock().unwrap().get(read).cloned();
                Box::pin(async move {
                    answer.ok_or(RemoteError {
                        error_code: 500,
                        ..Default::default()
                    })
                })
            });
        }
        port.register_module("SocialService".to_owned(), service);
    });
    let sockets = server.get_server_events_sender();
    std::thread::spawn(move || SocialRuntime::new().block_on(server.run()));
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut socket = tungstenite::accept(stream.unwrap()).unwrap();
            let signed_headers = socket.read().unwrap();
            assert!(signed_headers.is_text());
            let (received_sx, received_rx) = mpsc::unbounded_channel();
            let (to_send_sx, to_send_rx) = mpsc::unbounded_channel();
            let transport = ServerSocket {
                received: tokio::sync::Mutex::new(received_rx),
                to_send: to_send_sx,
            };
            assert!(sockets.send_attach_transport(Arc::new(transport)).is_ok());
            pump(socket, received_sx, to_send_rx);
        }
    });
}

/// A handler and the ends of its channels that its connections use.
struct Client {
    handler: SocialClientHandler,
    actions: UnboundedReceiver<UpsertFriendshipRequest>,
    queries: UnboundedReceiver<SocialQuery>,
    updates: UnboundedSender<FriendData>,
}

impl Client {
    fn new() -> Self {
        let (sender, actions) = mpsc::unbounded_channel();
        let (query_sender, queries) = mpsc::unbounded_channel();
        let (updates, friendship_receiver) = mpsc::unbounded_channel();
        let handler = SocialClientHandler {
            sender,
            query_sender,
            friendship_receiver,
            is_initialized: false,
            has_snapshot: false,
            sent_requests: Default::default(),
            received_requests: Default::default(),
            friends: Default::default(),
            friend_status: Default::default(),
            blocked: Default::default(),
            blocked_by: Default::default(),
            dm_privacy: Default::default(),
            unread_messages: Default::default(),
            friend_event_callback: Box::new(|_| ()),
            connectivity_callback: Box::new(|_, _| ()),
            block_update_callback: Box::new(|_, _| ()),
            community_connectivity_callback: Box::new(|_, _, _| ()),
            voice_callback: Box::new(|_| ()),
        };
        Self {
            handler,
            actions,
            queries,
            updates,
        }
    }

    /// Runs a connection and applies what it brought. The service has no update streams, so every
    /// connection ends by itself.
    fn connect_once(&mut self, runtime: &SocialRuntime, wallet: &wallet::Wallet) {
        let connection =
            run_one_connection(wallet, &mut self.actions, &mut self.queries, &self.updates);
        assert!(runtime.block_on(connection).is_err());
        self.handler.update();
    }
}

fn address(address: &str) -> Address {
    address.as_h160().unwrap()
}

#[test]
fn a_failed_read_at_connect_does_not_clear_the_blocks_or_the_requests() {
    let answers = Arc::new(Mutex::new(all_answers()));
    start_service(answers.clone());
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();
    let mut client = Client::new();

    // No blocks yet: they stay unknown, they are not an empty list.
    answers.lock().unwrap().remove(BLOCKS);
    client.connect_once(&runtime, &wallet);
    assert!(!client.handler.has_snapshot);

    *answers.lock().unwrap() = all_answers();
    client.connect_once(&runtime, &wallet);
    assert!(client.handler.has_snapshot);
    assert!(client.handler.friends.contains_key(&address(FRIEND)));
    assert!(client.handler.blocked.contains(&address(BLOCKED)));
    assert!(client.handler.blocked_by.contains(&address(BLOCKED_BY)));

    answers.lock().unwrap().remove(BLOCKS);
    client.connect_once(&runtime, &wallet);
    assert!(client.handler.blocked.contains(&address(BLOCKED)));
    assert!(client.handler.blocked_by.contains(&address(BLOCKED_BY)));

    // The two request lists fail inside a good answer; the blocks are read, and are none now.
    let internal_server_error = field(2, &[]);
    answers.lock().unwrap().extend([
        (RECEIVED, internal_server_error.clone()),
        (SENT, internal_server_error.clone()),
        (BLOCKS, vec![]),
    ]);
    client.connect_once(&runtime, &wallet);
    assert!(client.handler.blocked.is_empty());
    let requester = address(REQUESTER);
    assert!(client.handler.received_requests.contains_key(&requester));
    assert!(client.handler.sent_requests.contains_key(&requester));

    // The lists still fail, and the requester has become a friend or is blocked, either way.
    for (read, answer) in [
        (FRIENDS, field(1, &field(1, REQUESTER.as_bytes()))),
        (BLOCKS, field(1, REQUESTER.as_bytes())),
        (BLOCKS, field(2, REQUESTER.as_bytes())),
    ] {
        *answers.lock().unwrap() = all_answers();
        client.connect_once(&runtime, &wallet);
        assert!(client.handler.received_requests.contains_key(&requester));
        answers.lock().unwrap().extend([
            (RECEIVED, internal_server_error.clone()),
            (SENT, internal_server_error.clone()),
            (read, answer),
        ]);
        client.connect_once(&runtime, &wallet);
        assert!(client.handler.received_requests.is_empty(), "{read}");
        assert!(client.handler.sent_requests.is_empty(), "{read}");
    }

    // One list fails, and the other has the requester now: only the list that was read has them.
    for (failed, empty) in [(SENT, RECEIVED), (RECEIVED, SENT)] {
        answers.lock().unwrap().extend(all_answers());
        answers.lock().unwrap().insert(empty, field(1, &[]));
        client.connect_once(&runtime, &wallet);
        answers.lock().unwrap().extend(all_answers());
        let failure = internal_server_error.clone();
        answers.lock().unwrap().insert(failed, failure);
        client.connect_once(&runtime, &wallet);
        let received = client.handler.received_requests.contains_key(&requester);
        let sent = client.handler.sent_requests.contains_key(&requester);
        assert_eq!((received, sent), (failed == SENT, failed == RECEIVED));
    }

    // The next handler of the account starts with them.
    client.connect_once(&runtime, &wallet);
    let mut next = Client::new();
    next.handler.carry(client.handler.into_carried());
    assert!(next.handler.has_snapshot);
    assert!(next.handler.sent_requests.contains_key(&requester));
    assert!(next.handler.blocked.contains(&address(BLOCKED)));
}

/// A list kept over a failed read can hold a request that ended meanwhile.
#[test]
fn a_live_change_leaves_nobody_in_both_request_lists_or_a_friend_in_one() {
    use friendship_update::{AcceptResponse, RequestResponse, Update};
    let requester = address(REQUESTER);
    let friend = FriendProfile {
        address: REQUESTER.to_owned(),
        ..Default::default()
    };
    let request = FriendshipRequestResponse {
        friend: Some(friend.clone()),
        ..Default::default()
    };
    let received = Update::Request(RequestResponse {
        friend: Some(friend.clone()),
        ..Default::default()
    });
    let accepted = Update::Accept(AcceptResponse {
        user: Some(User {
            address: REQUESTER.to_owned(),
        }),
    });
    let sent = FriendData::OwnRequestSent {
        address: requester,
        req: request.clone(),
    };
    let accepted_here = FriendData::OwnRequestAccepted {
        address: requester,
        profile: friend,
    };
    for (event, expected) in [
        (FriendData::FriendshipEvent(received), (true, false, false)),
        (sent, (false, true, false)),
        (FriendData::FriendshipEvent(accepted), (false, false, true)),
        (accepted_here, (false, false, true)),
    ] {
        let mut client = Client::new();
        let handler = &mut client.handler;
        handler.received_requests.insert(requester, request.clone());
        handler.sent_requests.insert(requester, request.clone());
        client.updates.send(event).unwrap();
        handler.update();
        let lists = (
            handler.received_requests.contains_key(&requester),
            handler.sent_requests.contains_key(&requester),
            handler.friends.contains_key(&requester),
        );
        assert_eq!(lists, expected);
    }
}

#[test]
fn a_failed_read_of_the_blocked_users_reaches_the_caller() {
    IoTaskPool::get_or_init(Default::default);
    let mut client = Client::new();
    let mut world = World::new();
    world.init_resource::<Events<SystemApi>>();
    world.insert_resource(SocialClient(Some(client.handler)));

    let (sx, rx) = RpcResultSender::channel();
    world.send_event(SystemApi::GetBlockedUsers(sx));
    world.run_system_once(handle_social_requests).unwrap();
    let Ok(SocialQuery::GetBlockedUsers { response }) = client.queries.try_recv() else {
        panic!("the service is not asked");
    };
    response.send(Err("not read".to_owned())).unwrap();
    assert_eq!(
        async_std::task::block_on(rx).unwrap().unwrap_err(),
        "not read"
    );
}

#[test]
fn reconnect_waits_stray_a_fifth_from_the_backoff_and_vary() {
    let backoff = Duration::from_secs(30);
    let waits: Vec<_> = (0..1000).map(|_| reconnect_delay(backoff)).collect();
    let bounds = Duration::from_secs(24)..=Duration::from_secs(36);
    assert!(waits.iter().all(|wait| bounds.contains(wait)), "{waits:?}");
    assert!(waits.iter().any(|wait| *wait < Duration::from_secs(27)));
    assert!(waits.iter().any(|wait| *wait > Duration::from_secs(33)));
}
