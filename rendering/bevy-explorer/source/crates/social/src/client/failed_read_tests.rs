//! What the client keeps when the social service cannot answer a read.

use std::{
    net::{TcpListener, TcpStream},
    sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError},
};

use bevy::{ecs::system::RunSystemOnce, prelude::*, tasks::IoTaskPool};
use common::{base_domain, rpc::RpcResultSender};
use dcl_rpc::{
    rpc_protocol::RemoteError,
    server::RpcServer,
    service_module_definition::ServiceModuleDefinition,
    stream_protocol::{Generator, GeneratorYielder},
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
const BLOCK: &str = "BlockUser";
const END_CALL: &str = "EndPrivateVoiceChat";

/// The updates without which a connection ends.
const UPDATES: [&str; 3] = [
    "SubscribeToFriendshipUpdates",
    "SubscribeToFriendConnectivityUpdates",
    "SubscribeToBlockUpdates",
];

/// The service's encoded answer to each read. A read that is not here answers an RPC error, and
/// so does a subscription.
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

/// What the service does to a connection that has sent it this many messages.
#[derive(Clone, Copy, Debug)]
enum Fault {
    Close(usize),
    AnswerNoMore(usize),
}

#[derive(Default)]
struct Service {
    answers: Mutex<Answers>,
    fault: Mutex<Option<Fault>>,
    /// How long each answer takes.
    delay: Mutex<Duration>,
    /// Each procedure it was asked for.
    asked: Mutex<Vec<&'static str>>,
    /// Keeps the updates' streams open.
    updates: Mutex<Vec<GeneratorYielder<Vec<u8>>>>,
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

/// Carries messages both ways until the client closes the socket, or the service's fault.
fn pump(
    service: &Service,
    mut socket: tungstenite::WebSocket<TcpStream>,
    received: UnboundedSender<Vec<u8>>,
    mut to_send: UnboundedReceiver<Vec<u8>>,
) {
    use std::io::ErrorKind::{TimedOut, WouldBlock};
    // a read with nothing to read ends soon, to let the answers out
    let turn = Some(Duration::from_millis(1));
    socket.get_ref().set_read_timeout(turn).unwrap();
    let mut messages = 0;
    loop {
        let fault = *service.fault.lock().unwrap();
        if matches!(fault, Some(Fault::Close(after)) if messages >= after) {
            let _ = socket.close(None);
            return;
        }
        while let Ok(message) = to_send.try_recv() {
            if socket.send(tungstenite::Message::Binary(message)).is_err() {
                return;
            }
        }
        match socket.read() {
            Ok(tungstenite::Message::Binary(message)) => {
                messages += 1;
                if !matches!(fault, Some(Fault::AnswerNoMore(after)) if messages >= after) {
                    received.send(message).unwrap();
                }
            }
            Ok(_) => (),
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), WouldBlock | TimedOut) => (),
            Err(_) => return,
        }
    }
}

fn not_read() -> RemoteError {
    RemoteError {
        error_code: 500,
        ..Default::default()
    }
}

/// The service that the tests share, because the client's address of it can be set only once. A
/// test holds it until it ends.
fn service() -> MutexGuard<'static, Arc<Service>> {
    static SERVICE: LazyLock<Mutex<Arc<Service>>> = LazyLock::new(|| start_service().into());
    let service = SERVICE.lock().unwrap_or_else(PoisonError::into_inner);
    *service.answers.lock().unwrap() = all_answers();
    *service.fault.lock().unwrap() = None;
    *service.delay.lock().unwrap() = Duration::ZERO;
    service.asked.lock().unwrap().clear();
    service
}

/// Points the client at a service. It serves one connection at a time, so the next one also shows
/// that the client closed the one before.
fn start_service() -> Arc<Service> {
    let service = Arc::new(Service::default());
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    base_domain::set_services([(base_domain::Service::SocialRpc, url.as_str())]).unwrap();

    let mut server = RpcServer::create(service.clone());
    server.set_module_registrator_handler(|port| {
        let mut service = ServiceModuleDefinition::<Arc<Service>>::new();
        for read in [FRIENDS, RECEIVED, SENT, BLOCKS, SETTINGS, BLOCK, END_CALL] {
            service.add_unary(read, move |_, context| {
                context.server_context.asked.lock().unwrap().push(read);
                let answers = context.server_context.answers.lock().unwrap();
                let answer = answers.get(read).cloned();
                let delay = *context.server_context.delay.lock().unwrap();
                Box::pin(async move {
                    async_std::task::sleep(delay).await;
                    answer.ok_or_else(not_read)
                })
            });
        }
        for updates in UPDATES {
            service.add_server_streams(updates, move |_, context| {
                Box::pin(async move {
                    let service = &context.server_context;
                    if !service.answers.lock().unwrap().contains_key(updates) {
                        return Err(not_read());
                    }
                    let (updates, yielder) = Generator::create();
                    service.updates.lock().unwrap().push(yielder);
                    Ok(updates)
                })
            });
        }
        port.register_module("SocialService".to_owned(), service);
    });
    let sockets = server.get_server_events_sender();
    std::thread::spawn(move || SocialRuntime::new().block_on(server.run()));
    let of_the_sockets = service.clone();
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
            pump(&of_the_sockets, socket, received_sx, to_send_rx);
        }
    });
    service
}

/// How long a test waits for a connection that has to end by itself.
const PATIENCE: Duration = Duration::from_secs(10);

/// A handler and the ends of its channels that its connections use.
struct Client {
    handler: SocialClientHandler,
    outbound: Outbound,
    updates: UnboundedSender<FriendData>,
}

impl Client {
    fn new() -> Self {
        let (sender, actions) = mpsc::unbounded_channel();
        let (query_sender, queries) = mpsc::unbounded_channel();
        let (voice_sender, voice) = mpsc::unbounded_channel();
        let (updates, friendship_receiver) = mpsc::unbounded_channel();
        let handler = SocialClientHandler {
            sender,
            query_sender,
            voice_sender,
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
            outbound: Outbound {
                actions,
                queries,
                voice,
            },
            updates,
        }
    }

    /// Runs a connection and applies what it brought. Without the updates' streams every
    /// connection ends by itself.
    fn connect_once(&mut self, runtime: &SocialRuntime, wallet: &wallet::Wallet) {
        self.connect(runtime, wallet, ANSWER_LIMIT);
        self.handler.update();
    }

    /// Runs a connection until it ends, and says whether it was ever connected.
    fn connect(
        &mut self,
        runtime: &SocialRuntime,
        wallet: &wallet::Wallet,
        limit: Duration,
    ) -> bool {
        let connected_at = OnceLock::new();
        let connection = run_one_connection(
            wallet,
            &mut self.outbound,
            &self.updates,
            &connected_at,
            limit,
        );
        let ended = runtime.block_on(async_std::future::timeout(PATIENCE, connection));
        assert!(ended.expect("the connection does not end").is_err());
        connected_at.get().is_some()
    }
}

fn address(address: &str) -> Address {
    address.as_h160().unwrap()
}

#[test]
fn a_failed_read_at_connect_does_not_clear_the_blocks_or_the_requests() {
    let service = service();
    let answers = &service.answers;
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();
    let mut client = Client::new();

    // No blocks yet: they stay unknown, they are not an empty list. The rest of what was read
    // counts: only friends may message a player who chose so.
    let only_friends = field(1, &field(1, &[1 << 3, 1]));
    answers.lock().unwrap().insert(SETTINGS, only_friends);
    answers.lock().unwrap().remove(BLOCKS);
    client.connect_once(&runtime, &wallet);
    assert!(!client.handler.has_snapshot);
    assert!(!client.handler.is_initialized);
    assert_eq!(client.handler.dm_privacy, DmPrivacy::OnlyFriends);
    assert!(client.handler.friends.contains_key(&address(FRIEND)));

    // The privacy cannot be read either: the known one stays.
    answers.lock().unwrap().remove(SETTINGS);
    client.connect_once(&runtime, &wallet);
    assert_eq!(client.handler.dm_privacy, DmPrivacy::OnlyFriends);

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
    client.handler.dm_privacy = DmPrivacy::OnlyFriends;
    let mut next = Client::new();
    next.handler.carry(client.handler.into_carried());
    assert!(next.handler.has_snapshot);
    assert!(next.handler.sent_requests.contains_key(&requester));
    assert!(next.handler.blocked.contains(&address(BLOCKED)));
    assert_eq!(next.handler.dm_privacy, DmPrivacy::OnlyFriends);
}

#[test]
fn blocks_that_changed_while_disconnected_are_told_as_updates() {
    let service = service();
    let answers = &service.answers;
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();
    let mut client = Client::new();
    let told = Arc::new(Mutex::new(Vec::new()));
    let tell = told.clone();
    client.handler.block_update_callback = Box::new(move |address, is_blocked| {
        tell.lock().unwrap().push((address.to_owned(), is_blocked));
    });
    let told_by_a_connection = |client: &mut Client| {
        client.connect_once(&runtime, &wallet);
        let mut told = std::mem::take(&mut *told.lock().unwrap());
        told.sort();
        told
    };

    // the first blocks are no change, and neither are the same ones again
    assert_eq!(told_by_a_connection(&mut client), []);
    assert_eq!(told_by_a_connection(&mut client), []);

    let blocked_by_another = field(2, REQUESTER.as_bytes());
    answers.lock().unwrap().insert(BLOCKS, blocked_by_another);
    let changes = [(BLOCKED, false), (BLOCKED_BY, false), (REQUESTER, true)];
    assert_eq!(
        told_by_a_connection(&mut client),
        changes.map(|(address, is_blocked)| (address.to_owned(), is_blocked))
    );

    // someone whose block changed in both directions is told once
    let blocked_here = field(1, REQUESTER.as_bytes());
    answers.lock().unwrap().insert(BLOCKS, blocked_here);
    assert_eq!(
        told_by_a_connection(&mut client),
        [(REQUESTER.to_owned(), false)]
    );
}

#[test]
fn what_waits_for_a_connection_that_fails_ends_with_an_error_and_never_runs() {
    let service = service();
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();
    let mut client = Client::new();
    client.connect_once(&runtime, &wallet);
    assert!(client.handler.is_initialized);

    // The connection is lost, and the handler does not know yet. Then only the blocks fail.
    let requester = address(REQUESTER);
    let mut block = client.handler.block_user(REQUESTER.to_owned()).unwrap();
    let mut request = client.handler.friend_request(requester, None).unwrap();
    let mut mutual = client
        .handler
        .get_mutual_friends(FRIEND.to_owned())
        .unwrap();
    let (response, mut call_ended) = tokio::sync::oneshot::channel();
    let end_call = VoiceQuery::EndPrivate {
        call_id: "call".to_owned(),
        response,
    };
    client.handler.voice(end_call).unwrap();
    service.answers.lock().unwrap().remove(BLOCKS);
    client.connect_once(&runtime, &wallet);
    use tokio::sync::oneshot::error::TryRecvError::{Closed, Empty};
    assert_eq!(block.try_recv(), Err(Closed));
    assert_eq!(request.try_recv(), Err(Closed));
    assert_eq!(mutual.try_recv().unwrap_err(), Closed);
    assert_eq!(call_ended.try_recv(), Err(Empty));

    // Once it knows, a change is refused at once and nothing of it is applied.
    client.updates.send(FriendData::Disconnected).unwrap();
    client.handler.update();
    let handler = &mut client.handler;
    assert!(handler.block_user(REQUESTER.to_owned()).is_err());
    assert!(handler.unblock_user(BLOCKED.to_owned()).is_err());
    assert!(handler.upsert_social_settings(DmPrivacy::All).is_err());
    assert!(handler.friend_request(requester, None).is_err());
    assert!(handler.cancel_request(requester).is_err());
    assert!(handler.accept_request(requester).is_err());
    assert!(handler.reject_request(requester).is_err());
    assert!(handler.delete_friend(address(FRIEND)).is_err());
    assert!(handler.sent_requests.contains_key(&requester));
    assert!(handler.received_requests.contains_key(&requester));

    // The next connection works: only the end of the call was still waiting for it.
    let subscriptions = UPDATES.map(|updates| (updates, vec![]));
    service.answers.lock().unwrap().extend(all_answers());
    service.answers.lock().unwrap().extend(subscriptions);
    service.answers.lock().unwrap().insert(END_CALL, vec![]);
    let connected_at = OnceLock::new();
    let connection = run_one_connection(
        &wallet,
        &mut client.outbound,
        &client.updates,
        &connected_at,
        ANSWER_LIMIT,
    );
    let answer = async {
        tokio::select! {
            ended = connection => panic!("{ended:?}"),
            answer = &mut call_ended => answer,
        }
    };
    let answer = runtime.block_on(async_std::future::timeout(PATIENCE, answer));
    assert!(answer.expect("the call is not ended").is_ok());
    assert!(!service.asked.lock().unwrap().contains(&BLOCK));
}

#[test]
fn a_connection_whose_handler_is_gone_still_ends_its_call() {
    let service = service();
    let subscriptions = UPDATES.map(|updates| (updates, vec![]));
    service.answers.lock().unwrap().extend(subscriptions);
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();
    let Client {
        handler,
        mut outbound,
        updates,
    } = Client::new();
    let connected_at = OnceLock::new();
    let mut connection = Box::pin(run_one_connection(
        &wallet,
        &mut outbound,
        &updates,
        &connected_at,
        ANSWER_LIMIT,
    ));
    let second = Duration::from_secs(1);
    let ended = runtime.block_on(async_std::future::timeout(second, &mut connection));
    assert!(ended.is_err(), "{ended:?}");
    assert!(connected_at.get().is_some());

    let (response, _) = tokio::sync::oneshot::channel();
    let call_id = "call".to_owned();
    let end_call = VoiceQuery::EndPrivate { call_id, response };
    handler.voice(end_call).unwrap();
    drop(handler);
    let ended = runtime.block_on(async_std::future::timeout(PATIENCE, connection));
    assert!(ended.expect("the connection does not end").is_ok());
    assert_eq!(service.asked.lock().unwrap().last(), Some(&END_CALL));
}

#[test]
fn a_setup_whose_answers_are_slow_together_but_not_alone_connects() {
    let service = service();
    let subscriptions = UPDATES.map(|updates| (updates, vec![]));
    service.answers.lock().unwrap().extend(subscriptions);
    // three pages of friends
    let total = field(2, &[1 << 3, 0xfa, 0x01]);
    service
        .answers
        .lock()
        .unwrap()
        .get_mut(FRIENDS)
        .unwrap()
        .extend(total);
    *service.delay.lock().unwrap() = Duration::from_millis(200);
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();
    let mut client = Client::new();
    let connected_at = OnceLock::new();
    let limit = Duration::from_secs(1);
    let started = web_time::Instant::now();
    let connection = run_one_connection(
        &wallet,
        &mut client.outbound,
        &client.updates,
        &connected_at,
        limit,
    );

    let ended = runtime.block_on(async_std::future::timeout(3 * limit, connection));
    assert!(ended.is_err(), "{ended:?}");
    let took = connected_at.get().unwrap().duration_since(started);
    assert!(took > limit, "{took:?}");
}

#[test]
fn a_connection_that_is_cut_while_connecting_ends_and_the_next_one_works() {
    let service = service();
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();

    // The third message asks for the friends.
    for (fault, limit) in [
        (Fault::Close(3), ANSWER_LIMIT),
        (Fault::AnswerNoMore(3), Duration::from_millis(500)),
    ] {
        let mut client = Client::new();
        *service.fault.lock().unwrap() = Some(fault);
        assert!(!client.connect(&runtime, &wallet, limit), "{fault:?}");
        client.handler.update();
        assert!(!client.handler.has_snapshot, "{fault:?}");

        *service.fault.lock().unwrap() = None;
        client.connect_once(&runtime, &wallet);
        assert!(client.handler.friends.contains_key(&address(FRIEND)));
    }
}

#[test]
fn a_connected_client_stays_after_the_answer_limit_until_the_socket_closes() {
    let service = service();
    let subscriptions = UPDATES.map(|updates| (updates, vec![]));
    service.answers.lock().unwrap().extend(subscriptions);
    let runtime = SocialRuntime::new();
    let mut wallet = wallet::Wallet::default();
    wallet.finalize_as_guest();
    let mut client = Client::new();
    let connected_at = OnceLock::new();
    let limit = Duration::from_secs(1);
    let mut connection = Box::pin(run_one_connection(
        &wallet,
        &mut client.outbound,
        &client.updates,
        &connected_at,
        limit,
    ));

    let ended = runtime.block_on(async_std::future::timeout(2 * limit, &mut connection));
    assert!(ended.is_err(), "{ended:?}");
    assert!(connected_at.get().is_some());

    *service.fault.lock().unwrap() = Some(Fault::Close(0));
    let ended = runtime.block_on(async_std::future::timeout(PATIENCE, connection));
    assert!(ended.expect("the connection does not end").is_err());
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
    let Ok(SocialQuery::GetBlockedUsers { response }) = client.outbound.queries.try_recv() else {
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

    // the HUD, which polls once a second, sees that the connection was lost
    let polled = Duration::from_millis(1100);
    assert!((0..1000).all(|_| reconnect_delay(INITIAL_BACKOFF) > polled));
}

#[test]
fn the_backoff_starts_over_only_after_a_minute_of_being_connected() {
    let backoff = Duration::from_secs(16);
    for (connected, expected) in [
        (None, backoff),
        (Some(Duration::from_secs(59)), backoff),
        (Some(Duration::from_secs(61)), INITIAL_BACKOFF),
    ] {
        assert_eq!(backoff_after(backoff, connected), expected, "{connected:?}");
    }
}
