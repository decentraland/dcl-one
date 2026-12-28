use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use prost::Message;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::sync::{Mutex, Semaphore};

use super::{RpcServer, RpcServerPort};
use crate::rpc::drpc::client::{ClientResultError, RpcClient, RpcClientModule, ServiceClient};
use crate::rpc::drpc::rpc_protocol::{
    CreatePort, CreatePortResponse, DestroyPort, RemoteError, Request, RequestModule,
    RequestModuleResponse, Response, RpcMessageTypes, StreamMessage,
    parse::{build_message_identifier, parse_header},
};
use crate::rpc::drpc::service_module_definition::ServiceModuleDefinition;
use crate::rpc::drpc::stream_protocol::Generator;
use crate::rpc::drpc::transport::memory::MemoryTransport;
use crate::rpc::drpc::transport::{Transport, TransportError, TransportMessage};

/// A socket that admits its first `admitted` sends and then never admits another byte, like
/// a client that stopped reading once its byte budget filled.
struct StalledTransport {
    inbound: Mutex<UnboundedReceiver<TransportMessage>>,
    admitted: AtomicUsize,
    stalled_sends: Arc<AtomicUsize>,
}

#[async_trait]
impl Transport for StalledTransport {
    async fn receive(&self) -> Result<TransportMessage, TransportError> {
        self.inbound
            .lock()
            .await
            .recv()
            .await
            .ok_or(TransportError::Closed)
    }

    async fn send(&self, _message: TransportMessage) -> Result<(), TransportError> {
        let admitted = self
            .admitted
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
        if admitted.is_ok() {
            return Ok(());
        }
        self.stalled_sends.fetch_add(1, Ordering::SeqCst);
        std::future::pending().await
    }

    async fn close(&self) {}
}

fn stalled(
    admitted: usize,
) -> (
    Arc<StalledTransport>,
    UnboundedSender<Vec<u8>>,
    Arc<AtomicUsize>,
) {
    let (client, inbound) = unbounded_channel();
    let stalled_sends = Arc::new(AtomicUsize::new(0));
    let transport = Arc::new(StalledTransport {
        inbound: Mutex::new(inbound),
        admitted: AtomicUsize::new(admitted),
        stalled_sends: stalled_sends.clone(),
    });
    (transport, client, stalled_sends)
}

struct Module;

impl<T: Transport> ServiceClient<T> for Module {
    fn set_client_module(_client_module: RpcClientModule<T>) -> Self {
        Module
    }
}

fn server() -> RpcServer<(), dyn Transport> {
    let mut server = RpcServer::<(), dyn Transport>::create(());
    server.set_module_registrator_handler(|port| {
        port.register_module("Module".to_string(), ServiceModuleDefinition::new());
    });
    server
}

async fn wait_for(counter: &AtomicUsize, expected: usize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while counter.load(Ordering::SeqCst) < expected {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the counter reached the expected number");
}

/// The healthy client attaches, creates a port and loads a module while `stalled` is stuck.
async fn healthy_client_is_served(events: &super::ServerEventsSender<dyn Transport>) {
    let (client_transport, server_transport) = MemoryTransport::create();
    events
        .send_attach_transport(Arc::new(server_transport))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut client = RpcClient::new(client_transport).await.unwrap();
        let port = client.create_port("healthy").await.unwrap();
        port.load_module::<Module>("Module").await.unwrap();
    })
    .await
    .expect(
        "a stalled client must not hold up another client's attach, CreatePort or RequestModule",
    );
}

#[tokio::test]
async fn stalled_server_ready_does_not_block_other_clients() {
    let mut server = server();
    let events = server.get_server_events_sender();
    tokio::spawn(async move { server.run().await });

    let (transport, _client, stalled_sends) = stalled(0);
    events.send_attach_transport(transport).unwrap();
    wait_for(&stalled_sends, 1).await;

    healthy_client_is_served(&events).await;
}

#[tokio::test]
async fn stalled_port_and_module_replies_do_not_block_other_clients() {
    let mut server = server();
    let events = server.get_server_events_sender();
    tokio::spawn(async move { server.run().await });

    // ServerReady is admitted; every reply after it waits forever.
    let (transport, client, stalled_sends) = stalled(1);
    events.send_attach_transport(transport).unwrap();
    client
        .send(
            CreatePort {
                message_identifier: build_message_identifier(RpcMessageTypes::CreatePort as u32, 1),
                port_name: "stalled".to_string(),
            }
            .encode_to_vec(),
        )
        .unwrap();
    wait_for(&stalled_sends, 1).await;
    client
        .send(
            RequestModule {
                message_identifier: build_message_identifier(
                    RpcMessageTypes::RequestModule as u32,
                    2,
                ),
                port_id: 1,
                module_name: "Module".to_string(),
            }
            .encode_to_vec(),
        )
        .unwrap();
    wait_for(&stalled_sends, 2).await;

    healthy_client_is_served(&events).await;
}

#[tokio::test]
async fn a_port_belongs_to_the_connection_that_created_it() {
    let mut server = server();
    let events = server.get_server_events_sender();
    tokio::spawn(async move { server.run().await });

    let (first, transport) = MemoryTransport::create();
    events.send_attach_transport(Arc::new(transport)).unwrap();
    let mut first = RpcClient::new(first).await.unwrap();
    let port = first.create_port("first").await.unwrap();

    let (second, transport) = MemoryTransport::create();
    events.send_attach_transport(Arc::new(transport)).unwrap();
    second.receive().await.unwrap();
    let header = |kind: RpcMessageTypes, number| build_message_identifier(kind as u32, number);
    let destroy = |number, port_id| {
        DestroyPort {
            message_identifier: header(RpcMessageTypes::DestroyPort, number),
            port_id,
        }
        .encode_to_vec()
    };
    let load = |number, port_id| {
        RequestModule {
            message_identifier: header(RpcMessageTypes::RequestModule, number),
            port_id,
            module_name: "Module".to_string(),
        }
        .encode_to_vec()
    };
    let request = Request {
        message_identifier: header(RpcMessageTypes::Request, 2),
        port_id: port.port_id(),
        ..Default::default()
    };
    let reply = async || {
        let reply = tokio::time::timeout(Duration::from_secs(5), second.receive());
        reply.await.unwrap().unwrap()
    };
    let refused_port = async || {
        let error = RemoteError::decode(reply().await.as_slice()).unwrap();
        (parse_header(&error.encode_to_vec()), error.error_code)
    };
    let not_found = (Some((RpcMessageTypes::RemoteErrorResponse, 2)), 2);

    // With a port of its own, the second connection still does not reach the first one's.
    let create = CreatePort {
        message_identifier: header(RpcMessageTypes::CreatePort, 1),
        port_name: "second".to_string(),
    };
    second.send(create.encode_to_vec()).await.unwrap();
    let own = CreatePortResponse::decode(reply().await.as_slice()).unwrap();
    second.send(request.encode_to_vec()).await.unwrap();
    assert_eq!(refused_port().await, not_found);
    second.send(load(2, port.port_id())).await.unwrap();
    assert_eq!(refused_port().await, not_found);
    second.send(destroy(1, port.port_id())).await.unwrap();
    second.send(load(2, own.port_id)).await.unwrap();
    let loaded = parse_header(&reply().await);
    assert_eq!(loaded, Some((RpcMessageTypes::RequestModuleResponse, 2)));
    port.load_module::<Module>("Module").await.unwrap();

    second.send(destroy(3, own.port_id)).await.unwrap();
    second.send(load(2, own.port_id)).await.unwrap();
    assert_eq!(refused_port().await, not_found);
}

#[tokio::test]
async fn closing_a_connection_removes_only_its_ports() {
    let mut server = server();
    let (closed, mut observed) = unbounded_channel();
    server.set_on_transport_closes_handler(move |_, id| closed.send(id).unwrap());
    let events = server.get_server_events_sender();
    let mut clients = Vec::new();
    for _ in 0..2 {
        let (client, transport) = MemoryTransport::create();
        events.send_attach_transport(Arc::new(transport)).unwrap();
        clients.push(client);
    }
    let session = async {
        for client in &clients {
            client.receive().await.unwrap();
            let create = CreatePort {
                message_identifier: build_message_identifier(RpcMessageTypes::CreatePort as u32, 1),
                port_name: "own".to_string(),
            };
            client.send(create.encode_to_vec()).await.unwrap();
            client.receive().await.unwrap();
        }
        clients.remove(0);
        observed.recv().await.unwrap()
    };
    let closed = tokio::select! {
        () = server.run() => unreachable!(),
        closed = tokio::time::timeout(Duration::from_secs(5), session) => closed.unwrap(),
    };
    assert_eq!(server.ports.len(), 1);
    assert!(!server.ports.contains_key(&closed));
}

fn recorder() -> dcl_metrics::PrometheusRecorder {
    dcl_metrics::Registry::new(&[super::FAMILIES])
        .unwrap()
        .build_recorder(dcl_metrics::PrometheusBuilder::new())
        .unwrap()
}

/// One refusal was counted, under `limit` alone.
fn assert_one_refusal(recorder: &dcl_metrics::PrometheusRecorder, limit: &str) {
    let rendered = recorder.handle().render();
    let samples: Vec<_> = rendered.lines().filter(|l| !l.starts_with('#')).collect();
    let expected = format!("social_rpc_limit_refusals_total{{limit=\"{limit}\"}} 1");
    assert_eq!(samples.join("\n").trim(), expected);
}

#[tokio::test]
async fn a_connection_holds_a_bounded_number_of_ports() {
    let recorder = recorder();
    let _recording = dcl_metrics::set_default_local_recorder(&recorder);
    let mut server = server();
    let events = server.get_server_events_sender();
    tokio::spawn(async move { server.run().await });

    let (client, transport) = MemoryTransport::create();
    events.send_attach_transport(Arc::new(transport)).unwrap();
    client.receive().await.unwrap();
    let header = |kind: RpcMessageTypes, number| build_message_identifier(kind as u32, number);
    let create = async |number| {
        let create = CreatePort {
            message_identifier: header(RpcMessageTypes::CreatePort, number),
            port_name: "port".to_string(),
        };
        client.send(create.encode_to_vec()).await.unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(5), client.receive());
        reply.await.unwrap().unwrap()
    };
    let mut last = Vec::new();
    for number in 1..=8 {
        last = create(number).await;
        let created = Some((RpcMessageTypes::CreatePortResponse, number));
        assert_eq!(parse_header(&last), created);
    }
    let refused = Some((RpcMessageTypes::RemoteErrorResponse, 9));
    assert_eq!(parse_header(&create(9).await), refused);
    assert_one_refusal(&recorder, "ports");

    healthy_client_is_served(&events).await;
    let destroy = DestroyPort {
        message_identifier: header(RpcMessageTypes::DestroyPort, 10),
        port_id: CreatePortResponse::decode(last.as_slice()).unwrap().port_id,
    };
    client.send(destroy.encode_to_vec()).await.unwrap();
    let created = Some((RpcMessageTypes::CreatePortResponse, 11));
    assert_eq!(parse_header(&create(11).await), created);
}

struct Loaded(RpcClientModule<MemoryTransport>);

impl ServiceClient<MemoryTransport> for Loaded {
    fn set_client_module(module: RpcClientModule<MemoryTransport>) -> Self {
        Loaded(module)
    }
}

/// `Module` with a call that waits for `gate`, counted in `started` and `finished`, and a
/// stream of the numbers 1 to 3 that waits for `items`. `closed` counts the closed connections.
#[derive(Clone)]
struct Gated {
    gate: Arc<Semaphore>,
    items: Arc<Semaphore>,
    started: Arc<AtomicUsize>,
    finished: Arc<AtomicUsize>,
    closed: Arc<AtomicUsize>,
}

impl Gated {
    fn new() -> Self {
        Self {
            gate: Arc::new(Semaphore::new(0)),
            items: Arc::new(Semaphore::new(0)),
            started: Arc::default(),
            finished: Arc::default(),
            closed: Arc::default(),
        }
    }

    fn serve(&self) -> super::ServerEventsSender<dyn Transport> {
        let mut server = RpcServer::<(), dyn Transport>::create(());
        let closed = self.closed.clone();
        server.set_on_transport_closes_handler(move |_, _| {
            closed.fetch_add(1, Ordering::SeqCst);
        });
        let state = self.clone();
        server.set_module_registrator_handler(move |port| {
            let mut module = ServiceModuleDefinition::new();
            let items = state.items.clone();
            let state = state.clone();
            module.add_unary("wait", move |_, _| {
                let state = state.clone();
                Box::pin(async move {
                    state.started.fetch_add(1, Ordering::SeqCst);
                    state.gate.acquire().await.unwrap().forget();
                    state.finished.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![])
                })
            });
            module.add_server_streams("count", move |_, _| {
                let items = items.clone();
                Box::pin(async move {
                    items.acquire().await.unwrap().forget();
                    let (generator, source) = Generator::create();
                    for number in 1..=3 {
                        let _ = source.r#yield(number.to_string().encode_to_vec()).await;
                    }
                    Ok(generator)
                })
            });
            port.register_module("Module".to_string(), module);
        });
        let events = server.get_server_events_sender();
        tokio::spawn(async move { server.run().await });
        events
    }
}

async fn connect_loaded(
    events: &super::ServerEventsSender<dyn Transport>,
) -> (RpcClient<MemoryTransport>, Arc<Loaded>) {
    connect_as(events, "account").await
}

async fn connect_as(
    events: &super::ServerEventsSender<dyn Transport>,
    account: &'static str,
) -> (RpcClient<MemoryTransport>, Arc<Loaded>) {
    let (client, transport) = MemoryTransport::create();
    let transport = Arc::new(transport.with_account(account));
    events.send_attach_transport(transport).unwrap();
    let mut client = RpcClient::new(client).await.unwrap();
    let port = client.create_port("port").await.unwrap();
    let module = Arc::new(port.load_module::<Loaded>("Module").await.unwrap());
    (client, module)
}

#[tokio::test]
async fn calls_past_the_connection_limit_are_refused_and_hold_up_nothing_else() {
    let recorder = recorder();
    let _recording = dcl_metrics::set_default_local_recorder(&recorder);
    let state = Gated::new();
    let events = state.serve();
    let (_client, module) = connect_loaded(&events).await;
    let mut stream = module
        .0
        .call_server_streams_procedure::<(), String>("count", ())
        .await
        .unwrap();
    let call = || {
        let module = module.clone();
        tokio::spawn(async move { module.0.call_unary_procedure::<(), ()>("wait", ()).await })
    };
    let running: Vec<_> = (0..32).map(|_| call()).collect();
    wait_for(&state.started, 32).await;

    let refused = tokio::time::timeout(Duration::from_secs(5), call());
    let refused = refused.await.expect("the call past the limit is answered");
    assert!(matches!(
        refused.unwrap(),
        Err(ClientResultError::Remote(error)) if error.error_code == 6
    ));
    assert_one_refusal(&recorder, "calls");
    // The items come only now, each after the acknowledgement of the one before it.
    state.items.add_permits(1);
    for number in ["1", "2", "3"] {
        let item = tokio::time::timeout(Duration::from_secs(5), stream.next());
        assert_eq!(item.await.unwrap().as_deref(), Some(number));
    }
    healthy_client_is_served(&events).await;

    state.gate.add_permits(33);
    for call in running {
        call.await.unwrap().unwrap();
    }
    call().await.unwrap().unwrap();
    assert_eq!(state.finished.load(Ordering::SeqCst), 33);
}

#[tokio::test]
async fn a_running_call_finishes_after_its_connection_closes() {
    let state = Gated::new();
    let events = state.serve();
    let (client, module) = connect_loaded(&events).await;
    let call =
        tokio::spawn(async move { module.0.call_unary_procedure::<(), ()>("wait", ()).await });
    wait_for(&state.started, 1).await;
    drop(client);
    call.abort();
    wait_for(&state.closed, 1).await;
    state.gate.add_permits(1);
    wait_for(&state.finished, 1).await;
}

#[tokio::test]
async fn an_account_shares_its_calls_over_its_connections_until_they_finish() {
    let state = Gated::new();
    let events = state.serve();
    let call = |module: &Arc<Loaded>| {
        let module = module.clone();
        tokio::spawn(async move { module.0.call_unary_procedure::<(), ()>("wait", ()).await })
    };
    let refused = async |module| {
        let answer = tokio::time::timeout(Duration::from_secs(5), call(module)).await;
        matches!(
            answer.expect("the call past the limit is answered").unwrap(),
            Err(ClientResultError::Remote(error)) if error.error_code == 6
        )
    };
    let (client, module) = connect_as(&events, "first").await;
    let running: Vec<_> = (0..32).map(|_| call(&module)).collect();
    wait_for(&state.started, 32).await;
    let (_second, second) = connect_as(&events, "first").await;
    assert!(refused(&second).await);

    drop((client, module));
    running.iter().for_each(tokio::task::JoinHandle::abort);
    wait_for(&state.closed, 1).await;
    assert!(refused(&second).await);
    let (_other, other) = connect_as(&events, "second").await;
    let other = call(&other);
    wait_for(&state.started, 33).await;

    state.gate.add_permits(34);
    wait_for(&state.finished, 33).await;
    other.await.unwrap().unwrap();
    call(&second).await.unwrap().unwrap();
}

#[tokio::test]
async fn the_call_count_of_an_account_that_left_is_dropped() {
    let mut server = server();
    for (id, account) in (1..).zip(["first", "second", "third", "fourth"]) {
        let (_, transport) = MemoryTransport::create();
        server.register_transport(id, Arc::new(transport.with_account(account)));
        server.transports.remove(&id);
    }
    assert_eq!(server.account_calls.len(), 1);
}

/// A client that writes its own frames and acknowledges only what a test tells it to.
struct Peer {
    transport: MemoryTransport,
    number: AtomicU32,
}

/// A port of a [`Peer`] with `Module` loaded, and the ids of its procedures.
struct LoadedPort {
    id: u32,
    procedures: HashMap<String, u32>,
}

impl Peer {
    /// Added to a request's number for the number of its input stream.
    const INPUT: u32 = 1000;

    async fn connect(events: &super::ServerEventsSender<dyn Transport>) -> Self {
        let (transport, server) = MemoryTransport::create();
        events.send_attach_transport(Arc::new(server)).unwrap();
        transport.receive().await.unwrap();
        Self {
            transport,
            number: AtomicU32::new(0),
        }
    }

    fn header(&self, kind: RpcMessageTypes) -> (u32, u32) {
        let number = self.number.fetch_add(1, Ordering::SeqCst) + 1;
        (number, build_message_identifier(kind as u32, number))
    }

    async fn send(&self, message: impl Message) {
        self.transport.send(message.encode_to_vec()).await.unwrap();
    }

    /// The next frame about the request `number` or its input; frames of others are skipped.
    async fn receive(&self, number: u32) -> Vec<u8> {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = self.transport.receive().await.unwrap();
                let (_, about) = parse_header(&frame).unwrap();
                if [number, number + Self::INPUT].contains(&about) {
                    return frame;
                }
            }
        })
        .await
        .expect("the request is answered")
    }

    async fn port(&self) -> LoadedPort {
        let (number, message_identifier) = self.header(RpcMessageTypes::CreatePort);
        let port_name = "port".to_string();
        self.send(CreatePort {
            message_identifier,
            port_name,
        })
        .await;
        let port = CreatePortResponse::decode(self.receive(number).await.as_slice()).unwrap();
        let (number, message_identifier) = self.header(RpcMessageTypes::RequestModule);
        self.send(RequestModule {
            message_identifier,
            port_id: port.port_id,
            module_name: "Module".to_string(),
        })
        .await;
        let module = RequestModuleResponse::decode(self.receive(number).await.as_slice()).unwrap();
        let procedures = module.procedures.into_iter();
        LoadedPort {
            id: port.port_id,
            procedures: procedures
                .map(|procedure| (procedure.procedure_name, procedure.procedure_id))
                .collect(),
        }
    }

    /// The number of the stream it opened, or the code it was refused with.
    async fn open(&self, port: &LoadedPort, procedure: &str) -> Result<u32, u32> {
        let (number, message_identifier) = self.header(RpcMessageTypes::Request);
        self.send(Request {
            message_identifier,
            port_id: port.id,
            procedure_id: port.procedures[procedure],
            client_stream: number + Self::INPUT,
            ..Default::default()
        })
        .await;
        let first = self.receive(number).await;
        match parse_header(&first).unwrap() {
            (RpcMessageTypes::RemoteErrorResponse, _) => {
                Err(RemoteError::decode(first.as_slice()).unwrap().error_code)
            }
            _ => Ok(number),
        }
    }

    async fn acknowledge(&self, port: &LoadedPort, number: u32) {
        self.send(StreamMessage {
            message_identifier: build_message_identifier(RpcMessageTypes::StreamAck as u32, number),
            port_id: port.id,
            ack: true,
            ..Default::default()
        })
        .await;
    }

    async fn close(&self, port: &LoadedPort, number: u32) {
        self.send(StreamMessage {
            message_identifier: build_message_identifier(
                RpcMessageTypes::StreamMessage as u32,
                number,
            ),
            port_id: port.id,
            closed: true,
            ..Default::default()
        })
        .await;
    }
}

/// `Module` with streams of each kind. `hold`, `item` (after one item), `input` and `both` stay
/// open; `finish`, `fail` and `panic` end. `started` counts the procedures that ran.
fn serve_streams(started: &Arc<AtomicUsize>) -> super::ServerEventsSender<dyn Transport> {
    let mut server = RpcServer::<(), dyn Transport>::create(());
    let started = started.clone();
    server.set_module_registrator_handler(move |port| {
        let mut module = ServiceModuleDefinition::new();
        for name in ["hold", "item", "finish", "fail", "panic"] {
            let started = started.clone();
            module.add_server_streams(name, move |_, _| {
                let started = started.clone();
                Box::pin(async move {
                    started.fetch_add(1, Ordering::SeqCst);
                    let (generator, source) = Generator::create();
                    match name {
                        "finish" => return Ok(generator),
                        "fail" => return Err(RemoteError::default()),
                        "panic" => panic!("the procedure panics"),
                        "item" => source.r#yield(vec![1]).await.unwrap(),
                        _ => {}
                    }
                    tokio::spawn(async move { source.closed().await });
                    Ok(generator)
                })
            });
        }
        module.add_client_streams("input", |mut input, _| {
            Box::pin(async move {
                while input.next().await.is_some() {}
                Ok(vec![])
            })
        });
        let started = started.clone();
        module.add_bidir_streams("both", move |input, _| {
            let started = started.clone();
            Box::pin(async move {
                started.fetch_add(1, Ordering::SeqCst);
                Ok(input)
            })
        });
        port.register_module("Module".to_string(), module);
    });
    let events = server.get_server_events_sender();
    tokio::spawn(async move { server.run().await });
    events
}

#[tokio::test]
async fn streams_past_the_connection_limit_are_refused_and_hold_up_nothing_else() {
    let recorder = recorder();
    let _recording = dcl_metrics::set_default_local_recorder(&recorder);
    let events = serve_streams(&Arc::default());
    let peer = Peer::connect(&events).await;
    let port = peer.port().await;
    for procedure in ["hold", "input", "both"].into_iter().cycle().take(32) {
        peer.open(&port, procedure).await.unwrap();
    }
    assert_eq!(peer.open(&port, "hold").await, Err(6));
    assert_one_refusal(&recorder, "streams");
    assert_eq!(peer.open(&port, "input").await, Err(6));
    assert_eq!(peer.open(&port, "both").await, Err(6));

    peer.port().await;
    healthy_client_is_served(&events).await;
    let other = Peer::connect(&events).await;
    let port = other.port().await;
    other.open(&port, "hold").await.unwrap();
}

#[tokio::test]
async fn a_stream_gives_its_place_back_however_it_ends() {
    #[derive(Clone, Copy, Debug)]
    enum End {
        ByItself,
        CloseInput,
        Close,
        DestroyPort,
    }
    // The procedure, whether its opening is acknowledged, and what ends it.
    for (procedure, acknowledged, end) in [
        ("finish", true, End::ByItself),
        ("fail", true, End::ByItself),
        ("panic", true, End::ByItself),
        ("input", false, End::CloseInput),
        ("hold", false, End::Close),
        ("hold", true, End::Close),
        ("item", true, End::Close),
        ("both", false, End::Close),
        ("both", true, End::Close),
        ("hold", false, End::DestroyPort),
        ("hold", true, End::DestroyPort),
        ("item", true, End::DestroyPort),
        ("input", false, End::DestroyPort),
        ("both", true, End::DestroyPort),
    ] {
        let case = format!("{procedure}, acknowledged: {acknowledged}, {end:?}");
        let started = Arc::new(AtomicUsize::new(0));
        let events = serve_streams(&started);
        let peer = Peer::connect(&events).await;
        let (port, other) = (peer.port().await, peer.port().await);
        for _ in 0..31 {
            peer.open(&port, "hold").await.unwrap();
        }
        let number = peer.open(&other, procedure).await.unwrap();
        assert_eq!(peer.open(&port, "hold").await, Err(6), "{case}");

        if acknowledged {
            peer.acknowledge(&other, number).await;
            wait_for(&started, 1).await;
        }
        if procedure == "item" {
            let item = StreamMessage::decode(peer.receive(number).await.as_slice()).unwrap();
            assert_eq!(item.payload, [1]);
        }
        match end {
            End::ByItself => {}
            End::CloseInput => peer.close(&other, number + Peer::INPUT).await,
            End::Close => peer.close(&other, number).await,
            End::DestroyPort => {
                let (_, message_identifier) = peer.header(RpcMessageTypes::DestroyPort);
                peer.send(DestroyPort {
                    message_identifier,
                    port_id: other.id,
                })
                .await;
            }
        }
        // The place is free only once the stream's task is done.
        tokio::time::timeout(Duration::from_secs(5), async {
            while peer.open(&port, "hold").await.is_err() {}
        })
        .await
        .unwrap_or_else(|_| panic!("no place came back: {case}"));
        assert_eq!(peer.open(&port, "hold").await, Err(6), "{case}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_connection_hands_the_server_loop_a_bounded_number_of_frames() {
    let mut server = server();
    let (tx, mut notifications) = unbounded_channel();
    server.process_server_events(tx);
    let (transport, client, _) = stalled(0);
    server
        .get_server_events_sender()
        .send_new_transport(1, transport)
        .unwrap();
    for _ in 0..100 {
        client.send(vec![42]).unwrap();
    }
    tokio::time::sleep(Duration::from_millis(1)).await;
    assert_eq!(notifications.len(), 32);
    for _ in 0..100 {
        let frame = tokio::time::timeout(Duration::from_secs(1), notifications.recv());
        assert!(frame.await.unwrap().is_some());
    }
}

/// Connected callbacks follow attach order even when an older ServerReady
/// stalls. Social's per-wallet admission is handled before transport attach.
#[tokio::test]
async fn connected_callbacks_follow_arrival_before_server_ready() {
    let mut server = server();
    let (connected, mut connections) = unbounded_channel();
    server.set_on_transport_connected_handler(move |_, id| {
        connected.send(id).unwrap();
    });
    let events = server.get_server_events_sender();
    let task = tokio::spawn(async move { server.run().await });
    let (slow, _client, stalled_sends) = stalled(0);
    events.send_attach_transport(slow).unwrap();
    wait_for(&stalled_sends, 1).await;
    healthy_client_is_served(&events).await;
    assert_eq!(connections.try_recv().unwrap(), 1);
    assert_eq!(connections.try_recv().unwrap(), 2);
    task.abort();
}

struct FailedReadyTransport;

#[async_trait]
impl Transport for FailedReadyTransport {
    async fn receive(&self) -> Result<TransportMessage, TransportError> {
        panic!("a failed handshake must never start reading");
    }

    async fn send(&self, _: TransportMessage) -> Result<(), TransportError> {
        Err(TransportError::Closed)
    }

    async fn close(&self) {}
}

#[tokio::test]
async fn a_failed_server_ready_releases_its_registered_transport() {
    let mut server = server();
    let (events, mut observed) = unbounded_channel();
    let connected = events.clone();
    server.set_on_transport_connected_handler(move |_, id| {
        connected.send(("connected", id)).unwrap();
    });
    server.set_on_transport_closes_handler(move |_, id| {
        events.send(("closed", id)).unwrap();
    });
    let sender = server.get_server_events_sender();
    let task = tokio::spawn(async move { server.run().await });
    sender
        .send_attach_transport(Arc::new(FailedReadyTransport))
        .unwrap();
    for expected in [("connected", 1), ("closed", 1)] {
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), observed.recv())
                .await
                .unwrap(),
            Some(expected)
        );
    }
    task.abort();
}

#[tokio::test(start_paused = true)]
async fn client_streams_on_two_connections_may_share_an_id_and_half_close_independently() {
    let mut server = server();
    let mut peers = Vec::new();
    for id in [1, 2] {
        let (peer, transport) = MemoryTransport::create();
        server.register_transport(id, Arc::new(transport));
        let mut module = ServiceModuleDefinition::new();
        module.add_client_streams("echo", |mut input, _| {
            Box::pin(async move {
                let first = input.next().await.unwrap();
                assert!(input.next().await.is_none());
                Ok(first)
            })
        });
        let mut port = RpcServerPort::new("input".into());
        port.register_module("module".into(), module);
        port.load_module("module".into()).unwrap();
        server.ports.entry(id).or_default().insert(id, port);
        let request = Request {
            message_identifier: build_message_identifier(RpcMessageTypes::Request as u32, 7),
            port_id: id,
            procedure_id: 1,
            client_stream: 3,
            ..Default::default()
        };
        server
            .handle_message(id, request.encode_to_vec(), RpcMessageTypes::Request, 7)
            .unwrap();
        let open = peer.receive().await.unwrap();
        assert_eq!(parse_header(&open), Some((RpcMessageTypes::StreamAck, 3)));
        peers.push((id, peer));
    }
    for (id, peer) in peers {
        let input = StreamMessage {
            message_identifier: build_message_identifier(RpcMessageTypes::StreamMessage as u32, 3),
            port_id: id,
            sequence_id: 1,
            payload: id.to_le_bytes().to_vec(),
            ..Default::default()
        };
        server
            .handle_message(id, input.encode_to_vec(), RpcMessageTypes::StreamMessage, 3)
            .unwrap();
        let ack = tokio::time::timeout(Duration::from_secs(1), peer.receive())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(parse_header(&ack), Some((RpcMessageTypes::StreamAck, 3)));
        let close = StreamMessage {
            closed: true,
            payload: vec![],
            ..input
        };
        server
            .handle_message(id, close.encode_to_vec(), RpcMessageTypes::StreamMessage, 3)
            .unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(1), peer.receive())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(parse_header(&reply), Some((RpcMessageTypes::Response, 7)));
        assert_eq!(
            Response::decode(reply.as_slice()).unwrap().payload,
            id.to_le_bytes()
        );
    }
}

struct ErrorCount(Arc<AtomicUsize>);

impl tracing::Subscriber for ErrorCount {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        *metadata.level() == tracing::Level::ERROR
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
    fn event(&self, _: &tracing::Event<'_>) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }
}

#[tokio::test(start_paused = true)]
async fn a_stopped_notifier_reports_failed_messages_but_not_late_close_notifications() {
    // Keep callsite interest dynamic even if another test hits the same event first.
    let _other = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
    let errors = Arc::new(AtomicUsize::new(0));
    let _capture = tracing::subscriber::set_default(ErrorCount(errors.clone()));
    let mut server = server();
    let (tx, rx) = unbounded_channel();
    server.process_server_events(tx);
    drop(rx);
    for send_frame in [false, true] {
        let (transport, client, _) = stalled(0);
        let weak = Arc::downgrade(&transport);
        server
            .get_server_events_sender()
            .send_new_transport(1, transport)
            .unwrap();
        if send_frame {
            client.send(vec![42]).unwrap();
        }
        drop(client);
        tokio::time::timeout(Duration::from_secs(1), async {
            while weak.upgrade().is_some() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(errors.load(Ordering::Relaxed), usize::from(send_frame));
    }
}
