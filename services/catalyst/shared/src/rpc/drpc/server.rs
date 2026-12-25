use super::{
    messages_handlers::{MAX_CALLS, ServerMessagesHandler},
    rpc_protocol::{
        CreatePort, CreatePortResponse, DestroyPort, ModuleProcedure, RemoteError,
        RemoteErrorResponse, Request, RequestModule, RequestModuleResponse, RpcMessageTypes,
        fill_remote_error,
        parse::{build_message_identifier, parse_header},
        server_ready_message,
    },
    service_module_definition::{ProcedureContext, ProcedureDefinition, ServiceModuleDefinition},
    transport::{Transport, TransportError, TransportMessage},
};
use dcl_metrics::{CounterFamily, Descriptor, Unit};
use prost::{Message, alloc::vec::Vec};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};
use tokio::sync::{
    OwnedSemaphorePermit, Semaphore,
    mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel},
};
use tracing::{debug, error};

/// Ports one connection holds at once; a client uses one.
const MAX_PORTS: usize = 8;
/// Frames of one connection waiting for the server loop. Past them its transport is not read.
const MAX_WAITING_FRAMES: usize = 32;

const LIMIT_REFUSALS: CounterFamily<1> = CounterFamily::new(
    "social_rpc_limit_refusals_total",
    "Social RPC requests refused because their connection or account was at a limit, by limit.",
    Some(Unit::Count),
    &["limit"],
);
pub const FAMILIES: &[Descriptor] = &[LIMIT_REFUSALS.descriptor];

/// Handler that runs each time that a port is created
type PortHandlerFn<Context> = dyn Fn(&mut RpcServerPort<Context>) + Send + Sync + 'static;

type TransportHandler<Transport> = dyn Fn(Arc<Transport>, TransportID) + Send + Sync + 'static;

type OnTransportClosesHandler<Transport> = TransportHandler<Transport>;

type OnTransportConnected<Transport> = TransportHandler<Transport>;

/// Either an error safe to expose to the client, or an internal one.
#[derive(Debug)]
pub enum ServerResultError {
    External(ServerError),
    Internal(ServerInternalError),
}

pub type ServerResult<T> = Result<T, ServerResultError>;

/// Reaches the client, as a [`super::rpc_protocol::RemoteError`].
#[derive(Debug)]
pub enum ServerError {
    ProtocolError,
    PortNotFound(u32),
    LoadModuleError,
    ModuleNotFound(String),
    ProcedureNotFound(u32),
    /// A [`Transport::send`] failed; the send is worth retrying.
    UnexpectedErrorOnTransport,
    /// The connection (for calls, the account) has as many of these as it may. The name goes
    /// to the client and is the metric's label.
    ConnectionLimit(&'static str),
}

impl RemoteErrorResponse for ServerError {
    fn error_code(&self) -> u32 {
        match self {
            Self::ProtocolError => 1,
            Self::PortNotFound(_) => 2,
            Self::ModuleNotFound(_) => 3,
            Self::ProcedureNotFound(_) => 4,
            Self::UnexpectedErrorOnTransport => 5,
            Self::ConnectionLimit(_) => 6,
            Self::LoadModuleError => 0,
        }
    }

    fn error_message(&self) -> String {
        match self {
            Self::ProtocolError => "Error on parsing a message. The content seems to be corrupted and not to meet the protocol requirements".to_string(),
            Self::PortNotFound(id) => format!("The given Port's ID: {id} was not found"),
            Self::LoadModuleError => "Error on loading a module".to_string(),
            Self::ModuleNotFound(module_name) => format!("Module wasn't found on the server, check the name: {module_name}"),
            Self::ProcedureNotFound(id) => format!("Procedure's ID: {id} wasn't found on the server"),
            Self::UnexpectedErrorOnTransport => "Error on the transport while sending the original procedure response".to_string(),
            Self::ConnectionLimit(what) => format!("Too many {what} at once"),
        }
    }
}

/// Never reaches the client.
#[derive(Debug)]
pub enum ServerInternalError {
    UnableToNofifyServer,
    TransportError,
    TransportNotAttached,
    InvalidHeader,
    TransportWasClosed,
}

type TransportID = u32;
type PortID = u32;

type TransportEvent<T, M> = (T, M);

enum ServerEvents<T: Transport + ?Sized> {
    Attach(Arc<T>),
    New(TransportID, Arc<T>),
    Close(TransportID),
}

enum TransportNotification<T: Transport + ?Sized> {
    /// The permit is the frame's place among its connection's [`MAX_WAITING_FRAMES`].
    NewMessage(
        TransportEvent<(Arc<T>, TransportID), TransportMessage>,
        OwnedSemaphorePermit,
    ),
    MustAttachTransport(Arc<T>),
    CloseTransport(TransportID),
}

/// Wraps a [`tokio::sync::mpsc::UnboundedSender`] so events can be sent to the server from another thread, e.g. a Websocket listener.
pub struct ServerEventsSender<T: Transport + ?Sized>(UnboundedSender<ServerEvents<T>>);

impl<T: Transport + ?Sized> ServerEventsSender<T> {
    /// `RpcServer::attach_transport` from another thread or background task, e.g. a listener
    /// accepting external connections.
    pub fn send_attach_transport(&self, transport: Arc<T>) -> ServerResult<()> {
        if self.0.send(ServerEvents::Attach(transport)).is_err() {
            return Err(ServerResultError::Internal(
                ServerInternalError::UnableToNofifyServer,
            ));
        }
        Ok(())
    }

    fn send_new_transport(&self, id: TransportID, transport: Arc<T>) -> ServerResult<()> {
        if self.0.send(ServerEvents::New(id, transport)).is_err() {
            error!("> RpcServer > Error on notifying the new transport {id}");
            return Err(ServerResultError::Internal(
                ServerInternalError::TransportNotAttached,
            ));
        }
        Ok(())
    }
}

impl<T: Transport + ?Sized> Clone for ServerEventsSender<T> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

/// A new server needs a transport attached and a port-creation handler set before it can
/// serve anything.
pub struct RpcServer<Context, T: Transport + ?Sized> {
    // Stream numbers are chosen independently by each client.
    transports: HashMap<TransportID, (Arc<T>, Arc<ServerMessagesHandler>)>,
    port_creation_handler: Option<Box<PortHandlerFn<Context>>>,
    on_transport_closes_handler: Option<Box<OnTransportClosesHandler<T>>>,
    on_transport_connected_handler: Option<Box<OnTransportConnected<T>>>,
    /// Each transport's own ports: a client addresses only the ones it created.
    ports: HashMap<TransportID, HashMap<PortID, RpcServerPort<Context>>>,
    /// The places for each account's unary calls, held by its connections and running calls.
    account_calls: HashMap<String, Weak<Semaphore>>,
    context: Arc<Context>,
    server_events_sender: ServerEventsSender<T>,
    /// An `Option` so it can be taken and moved into the background task.
    server_events_receiver: Option<UnboundedReceiver<ServerEvents<T>>>,
    next_transport_id: u32,
    next_port_id: u32,
}
impl<Context: Send + Sync + 'static, T: Transport + ?Sized + 'static> RpcServer<Context, T> {
    pub fn create(ctx: Context) -> Self {
        let channel = unbounded_channel();
        Self {
            transports: HashMap::new(),
            port_creation_handler: None,
            on_transport_connected_handler: None,
            on_transport_closes_handler: None,
            ports: HashMap::new(),
            account_calls: HashMap::new(),
            context: Arc::new(ctx),
            next_transport_id: 1,
            next_port_id: 1,
            server_events_sender: ServerEventsSender(channel.0),
            server_events_receiver: Some(channel.1),
        }
    }

    pub fn get_server_events_sender(&self) -> ServerEventsSender<T> {
        self.server_events_sender.clone()
    }

    /// Takes `&mut self`, so only the thread owning the [`RpcServer`] can call it; from
    /// anywhere else use [`ServerEventsSender::send_attach_transport`].
    pub async fn attach_transport(&mut self, transport: Arc<T>) -> ServerResult<()> {
        let id = self.next_transport_id;
        self.next_transport_id += 1;
        self.register_transport(id, transport.clone());
        Self::announce_transport(self.server_events_sender.clone(), id, transport).await
    }

    /// Sends `ServerReady` and only then starts reading the transport, so it is the first
    /// message the client sees (the client refuses any other). Transport callbacks run
    /// before this send, preserving attach order even when a handshake stalls.
    async fn announce_transport(
        events: ServerEventsSender<T>,
        id: TransportID,
        transport: Arc<T>,
    ) -> ServerResult<()> {
        if let Err(error) = transport.send(server_ready_message().encode_to_vec()).await {
            error!(
                "> RpcServer > new_transport_attached > Error while sending server ready message: {error:?}"
            );
            let _ = events.0.send(ServerEvents::Close(id));
            if !matches!(error, TransportError::Closed) {
                transport.close().await;
            }
            return Err(ServerResultError::Internal(
                ServerInternalError::TransportError,
            ));
        }
        events.send_new_transport(id, transport)
    }

    fn register_transport(&mut self, id: TransportID, transport: Arc<T>) {
        if let Some(handler) = &self.on_transport_connected_handler {
            handler(transport.clone(), id);
        }
        let messages = match transport.account() {
            Some(account) => ServerMessagesHandler::with_calls(self.calls_of(account)),
            None => ServerMessagesHandler::new(),
        };
        self.transports.insert(id, (transport, Arc::new(messages)));
    }

    fn calls_of(&mut self, account: &str) -> Arc<Semaphore> {
        if let Some(calls) = self.account_calls.get(account).and_then(Weak::upgrade) {
            return calls;
        }
        // Accounts that left are dropped once they outnumber the connections.
        if self.account_calls.len() > 2 * self.transports.len() {
            self.account_calls
                .retain(|_, calls| calls.strong_count() > 0);
        }
        let calls = Arc::new(Semaphore::new(MAX_CALLS));
        self.account_calls
            .insert(account.to_string(), Arc::downgrade(&calls));
        calls
    }

    /// The server loop never awaits a send: one client whose socket stops admitting bytes
    /// must not hold up any other client's attach, `CreatePort` or `RequestModule`.
    fn new_transport_attached(&mut self, transport: Arc<T>) {
        let id = self.next_transport_id;
        self.next_transport_id += 1;
        self.register_transport(id, transport.clone());
        let events = self.server_events_sender.clone();
        crate::task::spawn(async move {
            if let Err(error) = Self::announce_transport(events, id, transport).await {
                error!(
                    "> RpcServer > Error on attaching transport to the server in order to receive message from it: {error:?}"
                );
            }
        });
    }

    pub async fn run(&mut self) {
        let (transports_notifier, mut transports_notification_receiver) =
            unbounded_channel::<TransportNotification<T>>();
        self.process_server_events(transports_notifier);
        loop {
            match transports_notification_receiver.recv().await {
                Some(notification) => match notification {
                    TransportNotification::NewMessage(
                        ((transport, transport_id), event),
                        _place,
                    ) => match parse_header(&event) {
                        Some((message_type, message_number)) => {
                            match self.handle_message(
                                transport_id,
                                event,
                                message_type,
                                message_number,
                            ) {
                                Ok(_) => debug!("> RpcServer > Transport message handled!"),
                                Err(server_error) => match server_error {
                                    ServerResultError::External(server_external_error) => {
                                        if let ServerError::ConnectionLimit(limit) =
                                            server_external_error
                                        {
                                            LIMIT_REFUSALS.handle([limit]).increment(1);
                                            debug!(transport_id, limit, "RPC request refused");
                                        } else {
                                            error!(
                                                "> RpcServer > Server External Error {server_external_error:?}"
                                            );
                                        }
                                        crate::task::spawn(async move {
                                            let mut remote_error: RemoteError =
                                                server_external_error.into();
                                            fill_remote_error(&mut remote_error, message_number);
                                            if transport
                                                .send(remote_error.encode_to_vec())
                                                .await
                                                .is_err()
                                            {
                                                error!(
                                                    "> RpcServer > Error on sending the a RemoteError to the client {remote_error:?}"
                                                )
                                            }
                                        });
                                    }
                                    ServerResultError::Internal(server_internal_error) => {
                                        error!(
                                            "> RpcServer > Server Internal Error: {server_internal_error:?}"
                                        )
                                    }
                                },
                            }
                        }
                        None => {
                            error!(
                                "> RpcServer > A Invalid Header was sent by the client, message ignored"
                            );
                            continue;
                        }
                    },
                    TransportNotification::MustAttachTransport(transport) => {
                        self.new_transport_attached(transport);
                    }
                    TransportNotification::CloseTransport(id) => {
                        if let Some((transport, messages)) = self.transports.remove(&id) {
                            messages.disconnect();
                            if let Some(on_close_handler) = &self.on_transport_closes_handler {
                                on_close_handler(transport, id);
                            }
                            self.ports.remove(&id);
                        }
                    }
                },
                None => {
                    error!("> RpcServer > Transport notification receiver error");
                    break;
                }
            }
        }
    }

    /// Once every running transport has finished, this emits `ServerEvents::Terminated`,
    /// which closes both the transports notifier and the events channel.
    fn process_server_events(
        &mut self,
        transports_notifier: UnboundedSender<TransportNotification<T>>,
    ) {
        let mut events_receiver = if let Some(events_receiver) = self.server_events_receiver.take()
        {
            events_receiver
        } else {
            panic!(
                "> RpcServer > process_server_events > misuse of process_server_events, seems to be called more than one time"
            )
        };

        crate::task::spawn(async move {
            while let Some(event) = events_receiver.recv().await {
                match event {
                    ServerEvents::New(id, transport) => {
                        let tx_cloned = transports_notifier.clone();
                        crate::task::spawn(async move {
                            let places = Arc::new(Semaphore::new(MAX_WAITING_FRAMES));
                            loop {
                                // The loop never waits, so a place always comes free.
                                let Ok(place) = places.clone().acquire_owned().await else {
                                    break;
                                };
                                match transport.receive().await {
                                    Ok(event) => {
                                        if tx_cloned
                                            .send(TransportNotification::NewMessage(
                                                ((transport.clone(), id), event),
                                                place,
                                            ))
                                            .is_err()
                                        {
                                            error!(
                                                "> From a Transport > Error while sending new message from transport to server via notifier"
                                            );
                                            break;
                                        }
                                    }
                                    Err(error) => {
                                        if matches!(error, TransportError::Closed) {
                                            debug!(transport_id = id, "RPC transport closed");
                                            // The server loop may have already stopped at shutdown.
                                            let _ = tx_cloned
                                                .send(TransportNotification::CloseTransport(id));
                                            break;
                                        }
                                        error!("> From a Transport > Error on receiving {error:?}");
                                    }
                                }
                            }
                        });
                    }
                    ServerEvents::Close(id) => {
                        let _ = transports_notifier.send(TransportNotification::CloseTransport(id));
                    }
                    ServerEvents::Attach(transport) => {
                        if transports_notifier
                            .send(TransportNotification::MustAttachTransport(transport))
                            .is_err()
                        {
                            error!(
                                "> From a Transport > Error while notifying the server to attach a new transport"
                            );
                            continue;
                        };
                    }
                }
            }
        });
    }

    /// The handler is expected to register the port's services; a port with none is useless.
    pub fn set_module_registrator_handler<H>(&mut self, handler: H)
    where
        H: Fn(&mut RpcServerPort<Context>) + Send + Sync + 'static,
    {
        self.port_creation_handler = Some(Box::new(handler));
    }

    pub fn set_on_transport_closes_handler<H>(&mut self, handler: H)
    where
        H: Fn(Arc<T>, TransportID) + Send + Sync + 'static,
    {
        self.on_transport_closes_handler = Some(Box::new(handler));
    }

    /// The handler receives the transport ID the server assigned.
    pub fn set_on_transport_connected_handler<H>(&mut self, handler: H)
    where
        H: Fn(Arc<T>, TransportID) + Send + Sync + 'static,
    {
        self.on_transport_connected_handler = Some(Box::new(handler));
    }

    fn handle_request(
        &self,
        transport: Arc<T>,
        messages: Arc<ServerMessagesHandler>,
        transport_id: TransportID,
        message_number: u32,
        payload: Vec<u8>,
    ) -> ServerResult<()> {
        let request = Request::decode(payload.as_slice())
            .map_err(|_| ServerResultError::External(ServerError::ProtocolError))?;

        let port = self
            .ports
            .get(&transport_id)
            .and_then(|ports| ports.get(&request.port_id));
        match port {
            Some(port) => {
                let procedure_handler = port.get_procedure(request.procedure_id)?;
                let procedure_ctx = ProcedureContext {
                    server_context: self.context.clone(),
                    transport_id,
                };

                match procedure_handler {
                    ProcedureDefinition::Unary(procedure_handler) => {
                        messages.process_unary_request(
                            transport,
                            message_number,
                            procedure_handler(request.payload, procedure_ctx),
                        )?;
                    }
                    ProcedureDefinition::ServerStreams(procedure_handler) => messages
                        .process_server_streams_request(
                            transport,
                            message_number,
                            request.port_id,
                            procedure_handler(request.payload, procedure_ctx),
                        )?,
                    ProcedureDefinition::ClientStreams(procedure_handler) => messages
                        .process_client_streams_request(
                            transport,
                            message_number,
                            request.port_id,
                            request.client_stream,
                            move |input| procedure_handler(input, procedure_ctx),
                        )?,
                    ProcedureDefinition::BiStreams(procedure_handler) => messages
                        .process_bidir_streams_request(
                            transport,
                            message_number,
                            request.port_id,
                            request.client_stream,
                            move |input| procedure_handler(input, procedure_ctx),
                        )?,
                }

                Ok(())
            }
            _ => Err(ServerResultError::External(ServerError::PortNotFound(
                request.port_id,
            ))),
        }
    }

    fn handle_request_module(
        &mut self,
        transport: Arc<T>,
        transport_id: TransportID,
        message_number: u32,
        payload: Vec<u8>,
    ) -> ServerResult<()> {
        let request_module = RequestModule::decode(payload.as_slice())
            .map_err(|_| ServerResultError::External(ServerError::ProtocolError))?;
        let port = self
            .ports
            .get_mut(&transport_id)
            .and_then(|ports| ports.get_mut(&request_module.port_id));
        if let Some(port) = port {
            if let Ok(server_module_declaration) = port.load_module(request_module.module_name) {
                let mut procedures: Vec<ModuleProcedure> = Vec::default();
                for procedure in &server_module_declaration.procedures {
                    let module_procedure = ModuleProcedure {
                        procedure_name: procedure.procedure_name.clone(),
                        procedure_id: procedure.procedure_id,
                    };
                    procedures.push(module_procedure)
                }

                let response = RequestModuleResponse {
                    port_id: request_module.port_id,
                    message_identifier: build_message_identifier(
                        RpcMessageTypes::RequestModuleResponse as u32,
                        message_number,
                    ),
                    procedures,
                };
                spawn_reply(transport, response.encode_to_vec());
            } else {
                return Err(ServerResultError::External(ServerError::LoadModuleError));
            }
        } else {
            return Err(ServerResultError::External(ServerError::PortNotFound(
                request_module.port_id,
            )));
        }

        Ok(())
    }

    /// Calls the handler registered with
    /// [`RpcServer::set_module_registrator_handler`](#method.set_module_registrator_handler).
    fn handle_create_port(
        &mut self,
        transport: Arc<T>,
        transport_id: TransportID,
        message_number: u32,
        payload: Vec<u8>,
    ) -> ServerResult<()> {
        let port_id = self.next_port_id;
        let create_port = CreatePort::decode(payload.as_slice())
            .map_err(|_| ServerResultError::External(ServerError::ProtocolError))?;
        let ports = self.ports.entry(transport_id).or_default();
        if ports.len() >= MAX_PORTS {
            return Err(ServerResultError::External(ServerError::ConnectionLimit(
                "ports",
            )));
        }
        let port_name = create_port.port_name;
        let mut port = RpcServerPort::new(port_name.clone());

        if let Some(handler) = &self.port_creation_handler {
            handler(&mut port);
        }

        let response = CreatePortResponse {
            message_identifier: build_message_identifier(
                RpcMessageTypes::CreatePortResponse as u32,
                message_number,
            ),
            port_id,
        };
        // The client needs the port id before it can address the port, so replying after
        // registering it keeps the order the protocol needs.
        self.next_port_id += 1;
        ports.insert(port_id, port);
        spawn_reply(transport, response.encode_to_vec());

        Ok(())
    }

    fn handle_destroy_port(
        &mut self,
        transport_id: TransportID,
        messages: &ServerMessagesHandler,
        payload: Vec<u8>,
    ) -> ServerResult<()> {
        let destroy_port = DestroyPort::decode(payload.as_slice())
            .map_err(|_| ServerResultError::External(ServerError::ProtocolError))?;

        if let Some(ports) = self.ports.get_mut(&transport_id) {
            ports.remove(&destroy_port.port_id);
        }
        messages.end_port_streams(destroy_port.port_id);
        Ok(())
    }

    fn handle_message(
        &mut self,
        transport_id: TransportID,
        payload: Vec<u8>,
        message_type: RpcMessageTypes,
        message_number: u32,
    ) -> ServerResult<()> {
        let (transport, messages) = self
            .transports
            .get(&transport_id)
            .ok_or(ServerResultError::Internal(
                ServerInternalError::TransportNotAttached,
            ))?
            .clone();
        match message_type {
            RpcMessageTypes::Request => {
                self.handle_request(transport, messages, transport_id, message_number, payload)?
            }
            RpcMessageTypes::RequestModule => {
                self.handle_request_module(transport, transport_id, message_number, payload)?
            }
            RpcMessageTypes::CreatePort => {
                self.handle_create_port(transport, transport_id, message_number, payload)?
            }
            RpcMessageTypes::DestroyPort => {
                self.handle_destroy_port(transport_id, &messages, payload)?
            }
            RpcMessageTypes::StreamAck => messages
                .streams_handler
                .message_acknowledged_by_peer(message_number, payload),
            RpcMessageTypes::StreamMessage => {
                messages.notify_new_client_stream(transport, message_number, payload)
            }
            _ => {
                debug!("Unknown message");
            }
        };

        Ok(())
    }
}

/// Sends a reply off the server loop, like a unary response: a socket that stops admitting
/// bytes stalls only its own replies.
fn spawn_reply<T: Transport + ?Sized + 'static>(transport: Arc<T>, reply: Vec<u8>) {
    crate::task::spawn(async move {
        if let Err(error) = transport.send(reply).await {
            error!("> RpcServer > Error on sending a port or module reply: {error:?}");
        }
    });
}

pub struct RpcServerPort<Context> {
    pub name: String,
    /// Registered but not necessarily loaded.
    registered_modules: HashMap<String, ServiceModuleDefinition<Context>>,
    /// A module lands here only once a client asks for it.
    loaded_modules: HashMap<String, ServerModuleDeclaration>,
    procedures: HashMap<u32, ProcedureDefinition<Context>>,
    next_procedure_id: u32,
}

impl<Context> RpcServerPort<Context> {
    #[cfg(any(test, feature = "test-support"))]
    pub fn new_for_tests(name: &str) -> Self {
        Self::new(name.to_string())
    }

    /// The procedure names a registered module would expose, without loading it.
    #[cfg(any(test, feature = "test-support"))]
    pub fn registered_procedure_names(&self, module_name: &str) -> Vec<&str> {
        self.registered_modules
            .get(module_name)
            .map(|m| m.get_definitions().keys().map(String::as_str).collect())
            .unwrap_or_default()
    }

    fn new(name: String) -> Self {
        RpcServerPort {
            name,
            registered_modules: HashMap::new(),
            loaded_modules: HashMap::new(),
            procedures: HashMap::new(),
            next_procedure_id: 1,
        }
    }

    pub fn register_module(
        &mut self,
        module_name: String,
        service_definition: ServiceModuleDefinition<Context>,
    ) {
        self.registered_modules
            .insert(module_name, service_definition);
    }

    /// Returns the module if already loaded; otherwise loads it from
    /// `registered_modules`.
    fn load_module(&mut self, module_name: String) -> ServerResult<&ServerModuleDeclaration> {
        if self.loaded_modules.contains_key(&module_name) {
            Ok(self
                .loaded_modules
                .get(&module_name)
                .expect("Already checked."))
        } else {
            match self.registered_modules.get(&module_name) {
                None => Err(ServerResultError::External(ServerError::ModuleNotFound(
                    module_name,
                ))),
                Some(module_generator) => {
                    let mut server_module_declaration = ServerModuleDeclaration {
                        procedures: Vec::new(),
                    };

                    let definitions = module_generator.get_definitions();

                    for (procedure_name, procedure_definition) in definitions {
                        let current_id = self.next_procedure_id;
                        self.procedures
                            .insert(current_id, procedure_definition.clone());
                        server_module_declaration
                            .procedures
                            .push(ServerModuleProcedure {
                                procedure_name: procedure_name.clone(),
                                procedure_id: current_id,
                            });
                        self.next_procedure_id += 1;
                    }

                    self.loaded_modules
                        .insert(module_name.clone(), server_module_declaration);

                    let module_definition = self
                        .loaded_modules
                        .get(&module_name)
                        .ok_or(ServerResultError::External(ServerError::LoadModuleError))?;
                    Ok(module_definition)
                }
            }
        }
    }

    fn get_procedure(&self, procedure_id: u32) -> ServerResult<ProcedureDefinition<Context>> {
        match self.procedures.get(&procedure_id) {
            Some(procedure_definition) => Ok(procedure_definition.clone()),
            _ => Err(ServerResultError::External(ServerError::ProcedureNotFound(
                procedure_id,
            ))),
        }
    }
}

#[derive(Debug)]
pub struct ServerModuleProcedure {
    pub procedure_name: String,
    pub procedure_id: u32,
}

pub struct ServerModuleDeclaration {
    pub procedures: Vec<ServerModuleProcedure>,
}

#[cfg(test)]
mod tests;
