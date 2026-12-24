use super::{
    CommonError,
    rpc_protocol::{
        RemoteError, Response, RpcMessageTypes, StreamMessage, fill_remote_error,
        parse::{
            ParseErrors, build_message_identifier, parse_message_identifier, parse_protocol_message,
        },
    },
    server::{ServerError, ServerInternalError, ServerResult, ServerResultError},
    service_module_definition::{
        BiStreamsResponse, ClientStreamsResponse, ServerStreamsResponse, UnaryResponse,
    },
    stream_protocol::{Generator, stream_ack},
    transport::{Transport, TransportError},
};
use prost::Message;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{
    Mutex, OwnedSemaphorePermit, Semaphore,
    mpsc::{self, UnboundedSender},
    oneshot::{Receiver as OneShotReceiver, Sender as OneShotSender, channel as oneshot_channel},
};
use tracing::{debug, error};

use super::rpc_protocol::parse::parse_header;
use tokio::select;
use tokio_util::sync::CancellationToken;
use tracing::info;

struct InputFrame {
    sequence_id: u32,
    // A rejected frame keeps its place in ACK order without retaining the payload.
    payload: Option<Vec<u8>>,
}

/// Unary calls one account runs at once over all its connections, those it has closed
/// included. A stream is not a call: it stays open for the life of the connection.
pub(super) const MAX_CALLS: usize = 32;
/// Streams of every kind one connection holds open at once; a client uses six.
const MAX_STREAMS: usize = 32;

pub struct ServerMessagesHandler {
    pub streams_handler: Arc<StreamsHandler>,
    listeners: parking_lot::Mutex<HashMap<u32, mpsc::Sender<InputFrame>>>,
    calls: Arc<Semaphore>,
    streams: Arc<Semaphore>,
    /// The signal that ends each open stream, by the port and number of its request.
    stream_ends: parking_lot::Mutex<HashMap<(u32, u32), CancellationToken>>,
}

/// A stream's place among its connection's [`MAX_STREAMS`], held until its task is done.
struct OpenStream {
    messages: Arc<ServerMessagesHandler>,
    key: (u32, u32),
    ended: CancellationToken,
    _place: OwnedSemaphorePermit,
}

impl Drop for OpenStream {
    fn drop(&mut self) {
        self.ended.cancel();
        let mut ends = self.messages.stream_ends.lock();
        // A late cleanup must leave a replacement with the same key alone.
        if ends
            .get(&self.key)
            .is_some_and(CancellationToken::is_cancelled)
        {
            ends.remove(&self.key);
        }
    }
}

impl Default for ServerMessagesHandler {
    fn default() -> Self {
        Self {
            streams_handler: Arc::default(),
            listeners: parking_lot::Mutex::default(),
            calls: Arc::new(Semaphore::new(MAX_CALLS)),
            streams: Arc::new(Semaphore::new(MAX_STREAMS)),
            stream_ends: parking_lot::Mutex::default(),
        }
    }
}

impl ServerMessagesHandler {
    pub fn new() -> Self {
        Self::default()
    }

    /// A handler whose calls take their places from `calls`.
    pub(super) fn with_calls(calls: Arc<Semaphore>) -> Self {
        Self {
            calls,
            ..Self::default()
        }
    }

    pub(super) fn disconnect(&self) {
        self.streams_handler.disconnected.cancel();
        self.listeners.lock().clear();
    }

    /// Refuses a stream past [`MAX_STREAMS`].
    fn open_stream(
        self: &Arc<Self>,
        port_id: u32,
        message_number: u32,
    ) -> ServerResult<OpenStream> {
        let Ok(place) = self.streams.clone().try_acquire_owned() else {
            return Err(ServerResultError::External(ServerError::ConnectionLimit(
                "streams",
            )));
        };
        let key = (port_id, message_number);
        let ended = self.streams_handler.disconnected.child_token();
        if let Some(replaced) = self.stream_ends.lock().insert(key, ended.clone()) {
            replaced.cancel();
        }
        Ok(OpenStream {
            messages: self.clone(),
            key,
            ended,
            _place: place,
        })
    }

    /// Ends the streams of a destroyed port.
    pub(super) fn end_port_streams(&self, port_id: u32) {
        for ((port, _), ended) in &*self.stream_ends.lock() {
            if *port == port_id {
                ended.cancel();
            }
        }
    }

    /// Runs the handler in a spawned task, so requests are processed concurrently, and to its
    /// end even when the connection closes. A call past [`MAX_CALLS`] is refused: one waiting
    /// here would hold up the stream acknowledgements behind it.
    pub fn process_unary_request<T: Transport + ?Sized + 'static>(
        &self,
        transport: Arc<T>,
        message_number: u32,
        procedure_handler: UnaryResponse,
    ) -> ServerResult<()> {
        let call = self
            .calls
            .clone()
            .try_acquire_owned()
            .map_err(|_| ServerResultError::External(ServerError::ConnectionLimit("calls")))?;
        tokio::spawn(async move {
            let result = procedure_handler.await;
            // Before the answer, so the client that reads it can call again.
            drop(call);
            match result {
                Ok(procedure_response) => {
                    let response = Response {
                        message_identifier: build_message_identifier(
                            RpcMessageTypes::Response as u32,
                            message_number,
                        ),
                        payload: procedure_response,
                    };

                    if let Err(err) = transport.send(response.encode_to_vec()).await {
                        error!(
                            "> ServerMessagesHandler > Error on sending procedure response through a transport - message num: {message_number} - error: {err:?}"
                        );
                        if !matches!(err, TransportError::Closed) {
                            send_remote_error(
                                transport,
                                message_number,
                                ServerError::UnexpectedErrorOnTransport.into(),
                            )
                            .await;
                        }
                    }
                }
                Err(procedure_remote_error) => {
                    send_remote_error(transport, message_number, procedure_remote_error).await;
                }
            };
        });
        Ok(())
    }

    /// Runs the handler in a spawned task, so requests are processed concurrently.
    pub fn process_server_streams_request<T: Transport + ?Sized + 'static>(
        self: Arc<Self>,
        transport: Arc<T>,
        message_number: u32,
        port_id: u32,
        procedure_handler: ServerStreamsResponse,
    ) -> ServerResult<()> {
        let stream = self.open_stream(port_id, message_number)?;
        tokio::spawn(async move {
            self.serve_stream(
                transport,
                message_number,
                port_id,
                procedure_handler,
                &stream.ended,
            )
            .await;
        });
        Ok(())
    }

    /// `ended` stops the stream where it waits. A frame being sent is sent whole: a guarded
    /// send that is dropped closes the connection.
    async fn serve_stream<T: Transport + ?Sized + 'static>(
        &self,
        transport: Arc<T>,
        message_number: u32,
        port_id: u32,
        procedure_handler: ServerStreamsResponse,
        ended: &CancellationToken,
    ) {
        let closed = async {
            tokio::select! {
                _ = self.streams_handler.disconnected.cancelled() => {}
                _ = transport.wait_closed() => {}
            }
        };
        tokio::pin!(closed);
        let opening = tokio::select! {
            biased;
            _ = &mut closed => return,
            result = self.open_server_stream(transport.clone(), message_number, port_id) => result,
        };
        let listener = match opening {
            Ok(listener) => listener,
            Err(ServerResultError::Internal(ServerInternalError::TransportWasClosed)) => return,
            Err(error) => {
                error!(?error, "Error opening a server stream");
                send_remote_error(
                    transport.clone(),
                    message_number,
                    ServerError::UnexpectedErrorOnTransport.into(),
                )
                .await;
                return;
            }
        };
        // A disconnect must release the opening listener. A completed receive
        // means the sender was already removed or replaced.
        let mut reservation = AckReservation {
            handler: &self.streams_handler,
            key: Some(ack_key(port_id, message_number, 0)),
        };
        let ack = tokio::select! {
            biased;
            _ = &mut closed => return,
            _ = ended.cancelled() => return,
            ack = listener => ack.map(drop),
        };
        reservation.key = None;
        if let Err(error) = ack {
            error!(?error, "Stream open ACK sender dropped");
            return;
        }
        let setup = tokio::select! {
            biased;
            _ = &mut closed => return,
            _ = ended.cancelled() => return,
            result = procedure_handler => result,
        };
        let generator = match setup {
            Ok(generator) => generator,
            Err(error) => {
                send_remote_error(transport.clone(), message_number, error).await;
                return;
            }
        };
        let result = tokio::select! {
            biased;
            _ = &mut closed => return,
            result = self.streams_handler.send_stream_until(transport.clone(), generator, port_id, message_number, ended) => result,
        };
        if let Err(error) = result
            && !matches!(error, CommonError::TransportWasClosed)
        {
            error!(?error, "Error sending a server stream");
            send_remote_error(
                transport.clone(),
                message_number,
                ServerError::UnexpectedErrorOnTransport.into(),
            )
            .await;
        }
    }

    pub(super) fn process_client_streams_request<T: Transport + ?Sized + 'static>(
        self: Arc<Self>,
        transport: Arc<T>,
        message_number: u32,
        port_id: u32,
        client_stream_id: u32,
        procedure: impl FnOnce(Generator<Vec<u8>>) -> ClientStreamsResponse + Send + 'static,
    ) -> ServerResult<()> {
        self.clone().with_client_input(
            transport.clone(),
            message_number,
            port_id,
            client_stream_id,
            move |input, ended| async move {
                let result = select! {
                    biased;
                    _ = ended.cancelled() => return,
                    result = procedure(input) => result,
                };
                match result {
                    Ok(response) => {
                        self.send_response(transport, message_number, response)
                            .await
                    }
                    Err(error) => send_remote_error(transport, message_number, error).await,
                }
            },
        )
    }

    pub(super) fn process_bidir_streams_request<T: Transport + ?Sized + 'static>(
        self: Arc<Self>,
        transport: Arc<T>,
        message_number: u32,
        port_id: u32,
        client_stream_id: u32,
        procedure: impl FnOnce(Generator<Vec<u8>>) -> BiStreamsResponse + Send + 'static,
    ) -> ServerResult<()> {
        self.clone().with_client_input(
            transport.clone(),
            message_number,
            port_id,
            client_stream_id,
            move |input, ended| async move {
                self.serve_stream(transport, message_number, port_id, procedure(input), &ended)
                    .await;
            },
        )
    }

    // Publish the listener before acknowledging the open. The client may send its
    // first frame as soon as the ACK arrives. All sends stay off the server loop.
    fn with_client_input<T: Transport + ?Sized + 'static, F: Future<Output = ()> + Send>(
        self: Arc<Self>,
        transport: Arc<T>,
        message_number: u32,
        port_id: u32,
        id: u32,
        handle: impl FnOnce(Generator<Vec<u8>>, CancellationToken) -> F + Send + 'static,
    ) -> ServerResult<()> {
        let stream = self.open_stream(port_id, message_number)?;
        // One outstanding data frame and a reserved slot for an ordered rejection.
        let (sender, mut frames) = mpsc::channel(2);
        self.listeners.lock().insert(id, sender);
        crate::task::spawn(async move {
            let run = async {
                transport
                    .send(stream_ack(port_id, id, 0, false).encode_to_vec())
                    .await?;
                let (input, source) = Generator::client_input();
                let procedure = handle(input, stream.ended.clone());
                tokio::pin!(procedure);
                let mut pending = None;
                let finished = loop {
                    // The procedure frees input capacity. Keep polling it while
                    // staging a frame and remember which ACK is owed if it stops.
                    let sequence = tokio::select! {
                        biased;
                        _ = &mut procedure => break true,
                        _ = source.closed() => break false,
                        sequence = async {
                            let frame = frames.recv().await?;
                            pending = Some(frame.sequence_id);
                            source.r#yield(frame.payload?).await.ok()?;
                            pending.take()
                        } => sequence,
                    };
                    let Some(sequence) = sequence else {
                        break false;
                    };
                    transport
                        .send(stream_ack(port_id, id, sequence, false).encode_to_vec())
                        .await?;
                };
                drop(source);
                frames.close();
                self.forget_closed_input(id);
                // Release the in-flight frame first, then any queued before close.
                loop {
                    let sequence = if let Some(sequence) = pending.take() {
                        sequence
                    } else {
                        let Some(frame) = frames.recv().await else {
                            break;
                        };
                        frame.sequence_id
                    };
                    if let Err(error) = transport
                        .send(stream_ack(port_id, id, sequence, true).encode_to_vec())
                        .await
                    {
                        // The procedure may already have replied.
                        if !matches!(error, TransportError::Closed) {
                            error!(?error, "Error closing RPC input stream");
                        }
                        break;
                    }
                }
                if !finished {
                    procedure.await;
                }
                Ok::<(), TransportError>(())
            };
            tokio::select! {
                biased;
                _ = self.streams_handler.disconnected.cancelled() => {}
                _ = transport.wait_closed() => {}
                result = run => if let Err(error) = result && !matches!(error, TransportError::Closed) {
                    error!(?error, "Error acknowledging RPC input stream");
                    send_remote_error(
                        transport.clone(),
                        message_number,
                        ServerError::UnexpectedErrorOnTransport.into(),
                    ).await;
                }
            }
            drop(frames);
            self.forget_closed_input(id);
        });
        Ok(())
    }

    fn forget_closed_input(&self, id: u32) {
        let mut listeners = self.listeners.lock();
        // A late cleanup must leave a replacement with the same ID alone.
        if listeners.get(&id).is_some_and(mpsc::Sender::is_closed) {
            listeners.remove(&id);
        }
    }

    pub(super) fn notify_new_client_stream<T: Transport + ?Sized + 'static>(
        &self,
        transport: Arc<T>,
        message_number: u32,
        payload: Vec<u8>,
    ) {
        let message = match StreamMessage::decode(payload.as_slice()) {
            Ok(message) => message,
            Err(error) => {
                error!(?error, "Error decoding RPC input stream message");
                return;
            }
        };
        // Resolve the destination in frame order. A peer that sends ahead of
        // its ACK cannot make the server loop wait for a slow procedure.
        {
            let mut listeners = self.listeners.lock();
            if message.closed {
                // EOF follows every queued frame, even when the inbox is full.
                if listeners.remove(&message_number).is_none() {
                    // Not an input: the client is done with a stream it was reading.
                    let ends = self.stream_ends.lock();
                    if let Some(ended) = ends.get(&(message.port_id, message_number)) {
                        ended.cancel();
                    }
                }
                return;
            }
            if let Some(listener) = listeners.get(&message_number) {
                let frame = InputFrame {
                    sequence_id: message.sequence_id,
                    payload: (listener.capacity() > 1).then_some(message.payload),
                };
                match listener.try_send(frame) {
                    // A full inbox already contains a terminal rejection.
                    Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => return,
                    Err(mpsc::error::TrySendError::Closed(_)) => {}
                }
            }
        }
        if message.ack {
            return;
        }
        // The procedure stopped reading. Release a live peer waiting for its ACK.
        let ack = stream_ack(message.port_id, message_number, message.sequence_id, true);
        let disconnected = self.streams_handler.disconnected.clone();
        crate::task::spawn(async move {
            tokio::select! {
                biased;
                _ = disconnected.cancelled() => {}
                _ = transport.wait_closed() => {}
                result = transport.send(ack.encode_to_vec()) => if let Err(error) = result && !matches!(error, TransportError::Closed) {
                    error!(?error, "Error closing RPC input stream");
                }
            }
        });
    }

    /// Retries until [`Transport::send`] reports [`TransportError::Closed`].
    pub async fn send_response<T: Transport + ?Sized>(
        &self,
        transport: Arc<T>,
        message_number: u32,
        payload: Vec<u8>,
    ) {
        let response = Response {
            message_identifier: build_message_identifier(
                RpcMessageTypes::Response as u32,
                message_number,
            ),
            payload,
        };

        if let Err(err) = transport.send(response.encode_to_vec()).await {
            if !matches!(err, TransportError::Closed) {
                error!(
                    "> ServerMessagesHandler > send_response > Error while sending the original response through transport but it seems not to be closed"
                );
                send_remote_error(
                    transport,
                    message_number,
                    ServerError::UnexpectedErrorOnTransport.into(),
                )
                .await;
            } else {
                error!(
                    "> ServerMessagesHandler > send_response > Error while sending response through transport, it seems to be clsoed"
                );
            }
        }
    }

    async fn open_server_stream<T: Transport + ?Sized>(
        &self,
        transport: Arc<T>,
        message_number: u32,
        port_id: u32,
    ) -> ServerResult<OneShotReceiver<Vec<u8>>> {
        let opening_message = StreamMessage {
            closed: false,
            ack: false,
            sequence_id: 0,
            message_identifier: build_message_identifier(
                RpcMessageTypes::StreamMessage as u32,
                message_number,
            ),
            port_id,
            payload: vec![],
        };

        let receiver = self
            .streams_handler
            .send_stream(transport, opening_message, None)
            .await
            .map_err(|err| {
                if matches!(err, CommonError::TransportWasClosed) {
                    return ServerResultError::Internal(ServerInternalError::TransportWasClosed);
                }
                ServerResultError::Internal(ServerInternalError::TransportError)
            })?;

        receiver.ok_or(ServerResultError::Internal(
            ServerInternalError::TransportError,
        ))
    }
}

type StreamPackage = (RpcMessageTypes, u32, StreamMessage);

/// Owns the transport a `RpcClient` was built with, and routes each raw response to the
/// listener registered for its message id.
pub struct ClientMessagesHandler<T: Transport + ?Sized> {
    pub transport: Arc<T>,
    pub streams_handler: Arc<StreamsHandler>,
    /// Keyed by request message id; removed once that response arrives. The receiving side
    /// decodes the raw body.
    one_time_listeners: Mutex<HashMap<u32, OneShotSender<Vec<u8>>>>,
    /// Keyed by stream-request message id; fires on every response carrying that id.
    listeners: Mutex<HashMap<u32, UnboundedSender<StreamPackage>>>,
    /// Never triggering it leaves the background task running until the owning `RpcClient` is
    /// dropped.
    process_cancellation_token: CancellationToken,
}

impl<T: Transport + ?Sized + 'static> ClientMessagesHandler<T> {
    pub fn new(transport: Arc<T>) -> Self {
        Self {
            transport,
            one_time_listeners: Mutex::new(HashMap::new()),
            process_cancellation_token: CancellationToken::new(),
            listeners: Mutex::new(HashMap::new()),
            streams_handler: Arc::new(StreamsHandler::new()),
        }
    }

    pub fn start(self: Arc<Self>) {
        let token = self.process_cancellation_token.clone();
        tokio::spawn(async move {
            select! {
                _ = token.cancelled() => {
                    debug!("> ClientMessagesHandler > cancelled!");
                    self.transport.close().await;
                },
                _ = self.process() => {

                }
            }
        });
    }

    pub fn stop(&self) {
        self.process_cancellation_token.cancel();
    }

    async fn process(&self) {
        loop {
            match self.transport.receive().await {
                Ok(data) => {
                    let message_header = parse_header(&data);
                    match message_header {
                        Some((message_type, message_number)) => {
                            let mut read_callbacks = self.one_time_listeners.lock().await;
                            let sender = read_callbacks.remove(&message_number);
                            if let Some(sender) = sender {
                                match sender.send(data) {
                                    Ok(()) => {}
                                    Err(_) => {
                                        error!(
                                            "> ClientMessagesHandler > process > error while sending {} response",
                                            message_number
                                        );
                                        continue;
                                    }
                                }
                            } else {
                                let listeners = self.listeners.lock().await;
                                let listener = listeners.get(&message_number);

                                if let Some(listener) = listener {
                                    if let Ok(stream_message) =
                                        StreamMessage::decode(data.as_slice())
                                    {
                                        if let Err(error) = listener.send((
                                            message_type,
                                            message_number,
                                            stream_message,
                                        )) {
                                            error!(
                                                "> ClientMessagesHandler > process > Error while sending StreamMessage to a listener {error:?}"
                                            )
                                        }
                                    } else {
                                        error!(
                                            "> ClientMessagesHandler > process > Error while decoding bytes into a StreamMessage, something seems to be bad implemented"
                                        )
                                    }
                                } else {
                                    self.streams_handler
                                        .message_acknowledged_by_peer(message_number, data)
                                }
                            }
                        }
                        None => {
                            error!(
                                "> ClientMessagesHandler > process > Error on parsing message header - impossible to communicate the error to a listener, the message is corrupted or invalid"
                            );
                            continue;
                        }
                    }
                }
                Err(error) => {
                    error!("> ClientMessagesHandler > process > Error on receive {error:?}");
                    if matches!(error, TransportError::Closed) {
                        info!("> ClientMessagesHandler > process > closing...");
                        break;
                    }
                }
            }
        }
    }

    /// Sending only begins once the server acknowledges the open, and both the wait and the
    /// sending happen in a spawned task.
    pub fn await_server_ack_open_and_send_streams<M: Message + 'static>(
        self: Arc<Self>,
        open_promise: OneShotReceiver<Vec<u8>>,
        client_stream: Generator<M>,
        port_id: u32,
        client_message_id: u32,
    ) {
        let transport = self.transport.clone();
        tokio::spawn(async move {
            match open_promise.await {
                Ok(encoded_ack_response) => {
                    if let Ok(stream_message) =
                        StreamMessage::decode(encoded_ack_response.as_slice())
                    {
                        if stream_message.closed {
                            return;
                        }

                        let new_generator = Generator::from_generator(client_stream, |item| {
                            Some(item.encode_to_vec())
                        });

                        if let Err(error) = self
                            .streams_handler
                            .send_streams_through_transport(
                                transport,
                                new_generator,
                                port_id,
                                client_message_id,
                            )
                            .await
                        {
                            error!(
                                "> ClientMessagesHandler > await_server_ack_open_and_send_streams > Error while executing StreamsHandler::send_streams_through_transport - Error: {error:?}"
                            );
                        }
                    } else {
                        error!(
                            "> ClientMessagesHandler > await_server_ack_open_and_send_streams > Error while decoding bytes into StreamMessage"
                        )
                    }
                }
                Err(_) => {
                    error!(
                        "> ClientMessagesHandler > await_server_ack_open_and_send_streams > Error while awaiting the server to send the ACK for Open stream message, sender half seems to be dropped"
                    );
                }
            }
        });
    }

    pub async fn register_one_time_listener(
        &self,
        message_number: u32,
        callback: OneShotSender<Vec<u8>>,
    ) {
        let mut lock = self.one_time_listeners.lock().await;
        lock.insert(message_number, callback);
    }

    pub async fn unregister_one_time_listener(&self, message_number: u32) {
        self.one_time_listeners.lock().await.remove(&message_number);
    }

    pub async fn register_listener(
        &self,
        message_number: u32,
        callback: UnboundedSender<(RpcMessageTypes, u32, StreamMessage)>,
    ) {
        let mut lock = self.listeners.lock().await;
        lock.insert(message_number, callback);
    }

    pub async fn unregister_listener(&self, message_number: u32) {
        let mut lock = self.listeners.lock().await;
        lock.remove(&message_number);
    }
}

/// Identifies one stream message awaiting its acknowledge: port, message
/// number and sequence id.
type AckKey = (u32, u32, u32);

fn ack_key(port: u32, message: u32, sequence: u32) -> AckKey {
    (port, message, sequence)
}

/// Holds the per-message acknowledge listeners that pace stream sending.
#[derive(Default)]
pub struct StreamsHandler {
    disconnected: CancellationToken,
    ack_listeners: parking_lot::Mutex<HashMap<AckKey, OneShotSender<Vec<u8>>>>,
}

async fn closed_or_ended<T: Transport + ?Sized>(transport: &T, ended: &CancellationToken) {
    tokio::select! {
        _ = ended.cancelled() => {}
        _ = transport.wait_closed() => {}
    }
}

// Synchronous short map lock makes cleanup cancellation-safe on every exit branch.
struct AckReservation<'a> {
    handler: &'a StreamsHandler,
    key: Option<AckKey>,
}
impl Drop for AckReservation<'_> {
    fn drop(&mut self) {
        if let Some(key) = self.key {
            self.handler.ack_listeners.lock().remove(&key);
        }
    }
}

struct BoundedStreamLifetime<T: Transport + ?Sized + 'static> {
    transport: Arc<T>,
    sequence: Arc<std::sync::atomic::AtomicU32>,
    port: u32,
    message: u32,
    armed: bool,
    disconnected: CancellationToken,
}
impl<T: Transport + ?Sized + 'static> Drop for BoundedStreamLifetime<T> {
    fn drop(&mut self) {
        if self.armed {
            let disconnected = self.disconnected.clone();
            let transport = self.transport.clone();
            let sequence = self.sequence.load(std::sync::atomic::Ordering::Relaxed);
            let port = self.port;
            let message = self.message;
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    StreamsHandler::close_bounded_stream(
                        transport,
                        sequence,
                        message,
                        port,
                        &disconnected,
                    )
                    .await;
                });
            }
        }
    }
}

impl StreamsHandler {
    #[cfg(test)]
    pub(crate) fn pending_ack_count(&self) -> usize {
        self.ack_listeners.lock().len()
    }
    #[cfg(test)]
    pub(crate) fn complete_test_ack(&self, port: u32, message: u32, sequence: u32, bytes: Vec<u8>) {
        if let Some(sender) = self
            .ack_listeners
            .lock()
            .remove(&ack_key(port, message, sequence))
        {
            let _ = sender.send(bytes);
        }
    }
    pub fn new() -> Self {
        Self::default()
    }

    async fn close_stream<T: Transport + ?Sized>(
        &self,
        transport: Arc<T>,
        sequence_id: u32,
        message_number: u32,
        port_id: u32,
    ) -> Result<(), CommonError> {
        let close_message = StreamMessage {
            closed: true,
            ack: false,
            sequence_id,
            message_identifier: build_message_identifier(
                RpcMessageTypes::StreamMessage as u32,
                message_number,
            ),
            port_id,
            payload: vec![],
        };

        transport
            .send(close_message.encode_to_vec())
            .await
            .map_err(|error| match error {
                TransportError::Closed => CommonError::TransportWasClosed,
                _ => CommonError::TransportError,
            })
    }

    /// One message in flight at a time: each [`StreamMessage`] carries the next sequence id
    /// and the next is not sent until the peer acknowledges it. The peer closing the stream
    /// stops the generator; otherwise the stream is closed when the generator runs dry.
    pub async fn send_streams_through_transport<T: Transport + ?Sized + 'static>(
        &self,
        transport: Arc<T>,
        stream_generator: Generator<Vec<u8>>,
        port_id: u32,
        message_number: u32,
    ) -> Result<(), CommonError> {
        self.send_stream_until(
            transport,
            stream_generator,
            port_id,
            message_number,
            &self.disconnected,
        )
        .await
    }

    /// [`Self::send_streams_through_transport`] that also stops, without a closing frame, when
    /// `ended` finds it waiting for an item or an acknowledgement.
    async fn send_stream_until<T: Transport + ?Sized + 'static>(
        &self,
        transport: Arc<T>,
        mut stream_generator: Generator<Vec<u8>>,
        port_id: u32,
        message_number: u32,
        ended: &CancellationToken,
    ) -> Result<(), CommonError> {
        if stream_generator.delivery_deadline().is_some() {
            return self
                .send_bounded_stream(transport, stream_generator, port_id, message_number, ended)
                .await;
        }
        let mut sequence_number = 0;
        let mut was_closed_by_peer = false;
        let mut closed = std::pin::pin!(closed_or_ended(&*transport, ended));
        // Disconnect and producer shutdown can happen together. Only a live peer
        // needs a terminal frame when the producer finishes.
        while let Some(item) = tokio::select! {
            biased;
            _ = &mut closed => return Err(CommonError::TransportWasClosed),
            item = stream_generator.next_item() => item,
        } {
            if item
                .delivery
                .as_ref()
                .is_some_and(|delivery| tokio::time::Instant::now() >= delivery.expires_at)
            {
                continue;
            }
            let candidate = sequence_number + 1;
            let current_message = StreamMessage {
                closed: false,
                ack: false,
                sequence_id: candidate,
                message_identifier: build_message_identifier(
                    RpcMessageTypes::StreamMessage as u32,
                    message_number,
                ),
                port_id,
                payload: item.value,
            };
            let transport_cloned = transport.clone();

            match self
                .send_stream(transport_cloned, current_message, item.delivery)
                .await
            {
                Ok(None) => continue,
                Ok(Some(listener)) => {
                    sequence_number = candidate;
                    let _reservation = AckReservation {
                        handler: self,
                        key: Some(ack_key(port_id, message_number, candidate)),
                    };
                    let ack = tokio::select! {
                        ack = listener => ack,
                        _ = &mut closed => return Err(CommonError::TransportWasClosed),
                    };
                    let ack_message = match ack {
                        Ok(msg) => match StreamMessage::decode(msg.as_slice()) {
                            Ok(msg) => msg,
                            Err(_) => {
                                error!(
                                    "> StreamsHandler > send_streams_through_transport > Error while decoding bytes into a StreamMessage"
                                );
                                return Err(CommonError::ProtocolError);
                            }
                        },
                        Err(e) => {
                            error!(
                                "> StreamsHandler > send_streams_through_transport > Error while waiting for an ACK Message, the sender half seems to be dropped: {e:?}"
                            );
                            return Err(CommonError::UnexpectedError(
                                "The sender half of a listener seems to be droppped".to_string(),
                            ));
                        }
                    };
                    if ack_message.ack {
                        debug!(
                            "> StreamsHandler > send_streams_through_transport > Listener received the ack for a message, continuing with the next stream"
                        );
                        continue;
                    } else if ack_message.closed {
                        debug!(
                            "> StreamsHandler > send_streams_through_transport > stream was closed by the other peer"
                        );
                        was_closed_by_peer = true;
                        stream_generator.close();
                        break;
                    }
                }
                Err(err) => return Err(err),
            }
        }

        if !was_closed_by_peer {
            self.close_stream(transport.clone(), sequence_number, message_number, port_id)
                .await?;
        }

        Ok(())
    }

    async fn send_bounded_stream<T: Transport + ?Sized + 'static>(
        &self,
        transport: Arc<T>,
        mut generator: Generator<Vec<u8>>,
        port_id: u32,
        message_number: u32,
        ended: &CancellationToken,
    ) -> Result<(), CommonError> {
        use super::stream_protocol::DeliveryCompletion;
        use super::transport::GuardedSend;
        enum Failure {
            Resync,
            Fatal(CommonError),
        }
        let sequence_view = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let mut lifetime = BoundedStreamLifetime {
            transport: transport.clone(),
            sequence: sequence_view.clone(),
            port: port_id,
            message: message_number,
            armed: true,
            disconnected: self.disconnected.clone(),
        };
        let mut sequence = 0;
        let mut closed = std::pin::pin!(closed_or_ended(&*transport, ended));
        while let Some(item) = tokio::select! {
            biased;
            _ = &mut closed => {
                lifetime.armed = false;
                return Err(CommonError::TransportWasClosed);
            }
            item = generator.next_item() => item,
        } {
            let Some(delivery) = item.delivery else {
                continue;
            };
            let mut completion = item.completion;
            let expires_at = delivery.expires_at;
            let candidate = sequence + 1;
            let message = StreamMessage {
                closed: false,
                ack: false,
                sequence_id: candidate,
                message_identifier: build_message_identifier(
                    RpcMessageTypes::StreamMessage as u32,
                    message_number,
                ),
                port_id,
                payload: item.value,
            };
            let key = ack_key(port_id, message_number, candidate);
            let (tx, rx) = oneshot_channel();
            self.ack_listeners.lock().insert(key, tx);
            let _reservation = AckReservation {
                handler: self,
                key: Some(key),
            };
            let handed_off = std::sync::atomic::AtomicBool::new(false);
            let exchange = async {
                match transport
                    .send_guarded(message.encode_to_vec(), delivery)
                    .await
                {
                    Ok(GuardedSend::Suppressed) => return Ok(None),
                    Ok(GuardedSend::Unsupported) => {
                        return Err(Failure::Fatal(CommonError::ProtocolError));
                    }
                    Ok(GuardedSend::Sent) => {
                        handed_off.store(true, std::sync::atomic::Ordering::Relaxed);
                    }
                    Err(TransportError::Closed) => {
                        return Err(Failure::Fatal(CommonError::TransportWasClosed));
                    }
                    Err(_) => return Err(Failure::Resync),
                }
                let bytes = tokio::select! {
                    bytes = rx => bytes.map_err(|_| Failure::Resync)?,
                    _ = &mut closed => return Err(Failure::Fatal(CommonError::TransportWasClosed)),
                };
                StreamMessage::decode(bytes.as_slice())
                    .map(Some)
                    .map_err(|_| Failure::Fatal(CommonError::ProtocolError))
            };
            let outcome = tokio::time::timeout_at(expires_at, exchange).await;
            if handed_off.load(std::sync::atomic::Ordering::Relaxed) {
                sequence = candidate;
                sequence_view.store(sequence, std::sync::atomic::Ordering::Relaxed);
            }
            match outcome {
                Ok(Ok(None)) => {
                    if let Some(done) = completion.take() {
                        let _ = done.send(DeliveryCompletion::Suppressed);
                    }
                    continue;
                }
                Ok(Ok(Some(ack))) => {
                    sequence = candidate;
                    if ack.ack {
                        if let Some(done) = completion.take() {
                            let _ = done.send(DeliveryCompletion::Acknowledged);
                        }
                        continue;
                    }
                    if ack.closed {
                        generator.close();
                        lifetime.armed = false;
                        return Ok(());
                    }
                    generator.close();
                    lifetime.armed = false;
                    return Err(CommonError::ProtocolError);
                }
                Ok(Err(Failure::Fatal(error))) => {
                    generator.close();
                    lifetime.armed = false;
                    return Err(error);
                }
                Ok(Err(Failure::Resync)) | Err(_) => {
                    generator.close();
                    break;
                }
            }
        }
        // A clean terminal frame is the existing caller's retry signal. Confirm physical
        // writer completion; failed cleanup retires the socket instead of a fatal RemoteError.
        Self::close_bounded_stream(
            transport.clone(),
            sequence,
            message_number,
            port_id,
            &self.disconnected,
        )
        .await;
        lifetime.armed = false;
        Ok(())
    }

    async fn close_bounded_stream<T: Transport + ?Sized>(
        transport: Arc<T>,
        sequence: u32,
        message: u32,
        port: u32,
        disconnected: &CancellationToken,
    ) {
        use super::transport::{GuardedDelivery, GuardedSend};
        let expires_at = tokio::time::Instant::now() + std::time::Duration::from_millis(100);
        let terminal = StreamMessage {
            closed: true,
            ack: false,
            sequence_id: sequence,
            message_identifier: build_message_identifier(
                RpcMessageTypes::StreamMessage as u32,
                message,
            ),
            port_id: port,
            payload: vec![],
        };
        let delivery = GuardedDelivery {
            max_frame_bytes: super::transport::MAX_GUARDED_MESSAGE_BYTES,
            guard: Arc::new(|| Box::pin(async { Ok(true) })),
            expires_at,
            cancel: tokio_util::sync::CancellationToken::new(),
        };
        let result = tokio::select! {
            biased;
            _ = disconnected.cancelled() => return,
            _ = transport.wait_closed() => return,
            result = tokio::time::timeout_at(expires_at, transport.send_guarded(terminal.encode_to_vec(), delivery)) => result,
        };
        if !matches!(result, Ok(Ok(GuardedSend::Sent))) {
            transport.close().await;
        }
    }

    /// Returns the acknowledge listener registered for the message. A send failure is reported
    /// to the client as a [`RemoteError`], unless [`Transport::send`] says
    /// [`TransportError::Closed`].
    async fn send_stream<T: Transport + ?Sized>(
        &self,
        transport: Arc<T>,
        message: StreamMessage,
        delivery: Option<super::transport::GuardedDelivery>,
    ) -> Result<Option<OneShotReceiver<Vec<u8>>>, CommonError> {
        let (_, message_number) = parse_message_identifier(message.message_identifier);
        let (tx, rx) = oneshot_channel();
        let key = ack_key(message.port_id, message_number, message.sequence_id);
        let mut reservation = AckReservation {
            handler: self,
            key: Some(key),
        };
        {
            let mut lock = self.ack_listeners.lock();
            if lock.insert(key, tx).is_some() {
                error!(
                    "> StreamsHandler > send_stram > Overriding TX for message_number: {message_number} and sequence_id: {}",
                    message.sequence_id
                );
            }
        }

        let result = if let Some(delivery) = delivery {
            match transport
                .send_guarded(message.encode_to_vec(), delivery)
                .await
            {
                Ok(super::transport::GuardedSend::Sent) => Ok(()),
                Ok(super::transport::GuardedSend::Suppressed) | Err(TransportError::Resync) => {
                    return Ok(None);
                }
                Ok(super::transport::GuardedSend::Unsupported) => Err(TransportError::Resync),
                Err(error) => Err(error),
            }
        } else {
            transport.send(message.encode_to_vec()).await
        };
        if let Err(error) = result {
            if matches!(error, TransportError::Closed) {
                return Err(CommonError::TransportWasClosed);
            }
            error!(
                "> StreamsHandler > send_stream > Error while sending through transport - message: {message:?} - Error: {error:?}"
            );
            return Err(CommonError::TransportError);
        }

        reservation.key = None;
        Ok(Some(rx))
    }

    /// Releases the sender in [`send_stream`](#method.send_stream) to send the next message.
    /// Parse inline and drop the listener lock before waking the sender.
    pub fn message_acknowledged_by_peer(&self, message_number: u32, payload: Vec<u8>) {
        match parse_protocol_message::<StreamMessage>(&payload) {
            Ok((_, _, stream_message)) => {
                let listener = {
                    let mut lock = self.ack_listeners.lock();
                    lock.remove(&ack_key(
                        stream_message.port_id,
                        message_number,
                        stream_message.sequence_id,
                    ))
                };
                match listener {
                    Some(sender) => {
                        if sender.send(payload).is_err() {
                            debug!(message_number, "RPC stream ended before ACK delivery");
                        }
                    }
                    None => {
                        debug!(
                            "> Streams Handler > message_acknowledged_by_peer > ack listener not found"
                        )
                    }
                }
            }
            Err(ParseErrors::IsARemoteError((_, remote_error))) => {
                error!(
                    "> Streams Handler > message_acknowledged_by_peer > Remote Error: {remote_error:?}"
                )
            }
            Err(err) => {
                error!(
                    "> Streams Handler > message_acknowledged_by_peer > Error on parsing: {err:?}"
                );
            }
        }
    }
}

async fn send_remote_error<T: Transport + ?Sized>(
    transport: Arc<T>,
    message_number: u32,
    mut remote_error: RemoteError,
) {
    fill_remote_error(&mut remote_error, message_number);
    let result = tokio::select! {
        biased;
        _ = transport.wait_closed() => return,
        result = transport.send(remote_error.encode_to_vec()) => result,
    };
    if let Err(err) = result
        && !matches!(err, TransportError::Closed)
    {
        error!(
            "> send_remote_error > Error while sending the remote error through a transport > RemoteError: {remote_error:?} - Error: {err:?}"
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::drpc::transport::memory::MemoryTransport;
    use std::time::Duration;

    struct RecordingTransport {
        writes: UnboundedSender<Vec<u8>>,
        disconnected: bool,
        closed: CancellationToken,
        hold_ack: Option<Arc<tokio::sync::Notify>>,
        fail_open: bool,
    }

    #[async_trait::async_trait]
    impl Transport for RecordingTransport {
        async fn receive(&self) -> Result<Vec<u8>, TransportError> {
            unreachable!()
        }

        async fn send(&self, bytes: Vec<u8>) -> Result<(), TransportError> {
            let terminal = matches!(
                parse_header(&bytes),
                Some((RpcMessageTypes::StreamMessage, _))
            ) && StreamMessage::decode(bytes.as_slice()).unwrap().closed;
            let fail_open = self.fail_open
                && matches!(parse_header(&bytes), Some((RpcMessageTypes::StreamAck, _)));
            let data_ack = matches!(parse_header(&bytes), Some((RpcMessageTypes::StreamAck, _)))
                && StreamMessage::decode(bytes.as_slice()).unwrap().sequence_id > 0;
            self.writes.send(bytes).unwrap();
            if data_ack && let Some(hold) = &self.hold_ack {
                hold.notified().await;
            }
            if !terminal && !fail_open {
                Ok(())
            } else if self.disconnected {
                Err(TransportError::Closed)
            } else {
                Err(std::io::Error::other("write failed").into())
            }
        }

        async fn send_guarded(
            &self,
            bytes: Vec<u8>,
            _: crate::rpc::drpc::transport::GuardedDelivery,
        ) -> Result<crate::rpc::drpc::transport::GuardedSend, TransportError> {
            self.writes.send(bytes).unwrap();
            if let Some(hold) = &self.hold_ack {
                hold.notified().await;
            }
            Ok(crate::rpc::drpc::transport::GuardedSend::Sent)
        }

        async fn wait_closed(&self) {
            self.closed.cancelled().await;
        }

        async fn close(&self) {
            self.closed.cancel();
        }
    }

    #[tokio::test]
    async fn a_live_peer_receives_the_procedure_error_and_a_closed_one_gets_no_write() {
        let (writes, mut frames) = tokio::sync::mpsc::unbounded_channel();
        let transport = Arc::new(RecordingTransport {
            writes,
            disconnected: false,
            closed: CancellationToken::new(),
            hold_ack: None,
            fail_open: false,
        });
        let error = RemoteError {
            error_code: 42,
            error_message: "procedure failed".into(),
            ..Default::default()
        };
        send_remote_error(transport.clone(), 7, error.clone()).await;
        let bytes = frames.try_recv().unwrap();
        assert_eq!(
            parse_header(&bytes),
            Some((RpcMessageTypes::RemoteErrorResponse, 7))
        );
        let received = RemoteError::decode(bytes.as_slice()).unwrap();
        assert_eq!(received.error_code, error.error_code);
        assert_eq!(received.error_message, error.error_message);
        transport.close().await;
        send_remote_error(transport, 8, error).await;
        assert!(frames.recv().await.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn terminal_write_failure_reports_a_remote_error_only_on_a_live_transport() {
        for disconnected in [true, false] {
            let handler = Arc::new(ServerMessagesHandler::new());
            let (writes, mut frames) = tokio::sync::mpsc::unbounded_channel();
            let (generator, _) = Generator::create();
            handler
                .clone()
                .process_server_streams_request(
                    Arc::new(RecordingTransport {
                        writes,
                        disconnected,
                        closed: CancellationToken::new(),
                        hold_ack: None,
                        fail_open: false,
                    }),
                    7,
                    1,
                    Box::pin(async move { Ok(generator) }),
                )
                .unwrap();
            let opening = frames.recv().await.unwrap();
            assert_eq!(
                parse_header(&opening),
                Some((RpcMessageTypes::StreamMessage, 7))
            );
            let ack = StreamMessage {
                message_identifier: build_message_identifier(RpcMessageTypes::StreamAck as u32, 7),
                ack: true,
                ..StreamMessage::decode(opening.as_slice()).unwrap()
            };
            handler
                .streams_handler
                .message_acknowledged_by_peer(7, ack.encode_to_vec());
            let terminal = frames.recv().await.unwrap();
            assert!(StreamMessage::decode(terminal.as_slice()).unwrap().closed);
            if !disconnected {
                let error = frames.recv().await.unwrap();
                assert_eq!(
                    parse_header(&error),
                    Some((RpcMessageTypes::RemoteErrorResponse, 7))
                );
                assert_eq!(RemoteError::decode(error.as_slice()).unwrap().error_code, 5);
            }
            assert!(frames.recv().await.is_none(), "unexpected extra send");
            assert_eq!(handler.streams_handler.pending_ack_count(), 0);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn disconnect_before_open_ack_releases_the_listener_and_procedure() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (peer, transport) = MemoryTransport::create();
        let (generator, source) = Generator::create();
        handler
            .clone()
            .process_server_streams_request(
                Arc::new(transport),
                7,
                1,
                Box::pin(async move { Ok(generator) }),
            )
            .unwrap();
        peer.receive().await.unwrap();
        assert_eq!(handler.streams_handler.pending_ack_count(), 1);
        drop(peer);
        tokio::time::timeout(Duration::from_secs(1), source.closed())
            .await
            .unwrap();
        assert_eq!(handler.streams_handler.pending_ack_count(), 0);
        tokio::task::yield_now().await;
        assert_eq!(handler.streams.available_permits(), MAX_STREAMS);
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_stream_sends_the_guarded_frame_it_began_and_then_ends() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (writes, mut frames) = tokio::sync::mpsc::unbounded_channel();
        let hold = Arc::new(tokio::sync::Notify::new());
        let transport = Arc::new(RecordingTransport {
            writes,
            disconnected: false,
            closed: CancellationToken::new(),
            hold_ack: Some(hold.clone()),
            fail_open: false,
        });
        let (updates, source) = Generator::create();
        source
            .yield_guarded_for(
                StreamMessage::default(),
                Arc::new(|| Box::pin(async { Ok(true) })),
                Duration::from_secs(30),
            )
            .await
            .unwrap();
        let updates = Generator::from_generator(updates, |update: StreamMessage| {
            Some(update.encode_to_vec())
        });
        handler
            .clone()
            .process_server_streams_request(
                transport.clone(),
                7,
                1,
                Box::pin(async move { Ok(updates) }),
            )
            .unwrap();
        frames.recv().await.unwrap();
        handler.streams_handler.complete_test_ack(1, 7, 0, vec![]);
        frames.recv().await.unwrap();
        let close = StreamMessage {
            port_id: 1,
            closed: true,
            ..Default::default()
        };
        handler.notify_new_client_stream(transport, 7, close.encode_to_vec());
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert_eq!(handler.streams.available_permits(), MAX_STREAMS - 1);

        hold.notify_one();
        tokio::time::timeout(Duration::from_secs(1), source.closed())
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert_eq!(handler.streams.available_permits(), MAX_STREAMS);
        assert_eq!(handler.streams_handler.pending_ack_count(), 0);
        assert!(frames.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn disconnect_cancels_a_pending_stream_procedure_after_open_ack() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (peer, transport) = MemoryTransport::create();
        let (started, setup) = oneshot_channel();
        let (guard, released) = oneshot_channel::<()>();
        handler
            .clone()
            .process_server_streams_request(
                Arc::new(transport),
                7,
                1,
                Box::pin(async move {
                    let _guard = guard;
                    started.send(()).unwrap();
                    std::future::pending().await
                }),
            )
            .unwrap();
        peer.receive().await.unwrap();
        handler.streams_handler.complete_test_ack(1, 7, 0, vec![]);
        setup.await.unwrap();
        drop(peer);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), released)
                .await
                .unwrap()
                .is_err()
        );
        assert_eq!(handler.streams_handler.pending_ack_count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_input_reader_paces_acks_without_stalling_other_calls() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (peer, transport) = MemoryTransport::create();
        let transport = Arc::new(transport);
        let (resume, paused) = oneshot_channel();
        handler
            .clone()
            .process_client_streams_request(transport.clone(), 7, 1, 3, move |input| {
                Box::pin(async move {
                    paused.await.unwrap();
                    Ok(collect_input(input).await)
                })
            })
            .unwrap();
        expect_input_ack(&peer, 0, false).await;
        send_input(&handler, &transport, 1);
        expect_input_ack(&peer, 1, false).await;
        send_input(&handler, &transport, 2);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), peer.receive())
                .await
                .is_err()
        );
        handler
            .process_unary_request(transport.clone(), 8, Box::pin(async { Ok(vec![]) }))
            .unwrap();
        let reply = receive_frame(&peer).await;
        assert_eq!(parse_header(&reply), Some((RpcMessageTypes::Response, 8)));
        resume.send(()).unwrap();
        expect_input_ack(&peer, 2, false).await;
        close_input(&handler, transport);
        let reply = receive_frame(&peer).await;
        assert_eq!(parse_header(&reply), Some((RpcMessageTypes::Response, 7)));
        assert_eq!(
            Response::decode(reply.as_slice()).unwrap().payload,
            vec![1, 2]
        );
        assert!(handler.listeners.lock().is_empty());
    }

    async fn collect_input(mut input: Generator<Vec<u8>>) -> Vec<u8> {
        let mut bytes = Vec::new();
        while let Some(payload) = input.next().await {
            bytes.extend(payload);
        }
        bytes
    }

    fn close_input(handler: &ServerMessagesHandler, transport: Arc<MemoryTransport>) {
        handler.notify_new_client_stream(
            transport,
            3,
            StreamMessage {
                port_id: 1,
                sequence_id: 2,
                closed: true,
                ..Default::default()
            }
            .encode_to_vec(),
        );
    }

    fn send_input(
        handler: &ServerMessagesHandler,
        transport: &Arc<MemoryTransport>,
        sequence_id: u8,
    ) {
        handler.notify_new_client_stream(
            transport.clone(),
            3,
            StreamMessage {
                port_id: 1,
                sequence_id: sequence_id.into(),
                payload: vec![sequence_id],
                ..Default::default()
            }
            .encode_to_vec(),
        );
    }

    async fn receive_frame(peer: &MemoryTransport) -> Vec<u8> {
        tokio::time::timeout(Duration::from_secs(1), peer.receive())
            .await
            .unwrap()
            .unwrap()
    }

    async fn expect_input_ack(peer: &MemoryTransport, sequence_id: u32, closed: bool) {
        let bytes = receive_frame(peer).await;
        assert_eq!(
            StreamMessage::decode(bytes.as_slice()).unwrap(),
            stream_ack(1, 3, sequence_id, closed)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_full_listener_orders_the_terminal_ack_and_delivers_eof() {
        for half_close in [false, true] {
            let handler = Arc::new(ServerMessagesHandler::new());
            let (peer, transport) = MemoryTransport::create();
            let transport = Arc::new(transport);
            handler
                .clone()
                .process_client_streams_request(transport.clone(), 7, 1, 3, |input| {
                    Box::pin(async move { Ok(collect_input(input).await) })
                })
                .unwrap();
            // Fill the inbox before the input task gets its first poll.
            send_input(&handler, &transport, 1);
            send_input(&handler, &transport, 2);
            send_input(&handler, &transport, 3);
            if half_close {
                close_input(&handler, transport);
            }
            expect_input_ack(&peer, 0, false).await;
            expect_input_ack(&peer, 1, false).await;
            expect_input_ack(&peer, 2, true).await;
            let reply = receive_frame(&peer).await;
            assert_eq!(parse_header(&reply), Some((RpcMessageTypes::Response, 7)));
            assert_eq!(Response::decode(reply.as_slice()).unwrap().payload, vec![1]);
            assert!(handler.listeners.lock().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_a_full_input_releases_the_waiting_peer_before_the_reply() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (peer, transport) = MemoryTransport::create();
        let transport = Arc::new(transport);
        let (stop, stopped) = oneshot_channel();
        let (reply, ready) = oneshot_channel();
        handler
            .clone()
            .process_client_streams_request(transport.clone(), 7, 1, 3, move |input| {
                Box::pin(async move {
                    stopped.await.unwrap();
                    drop(input);
                    ready.await.unwrap();
                    Ok(vec![])
                })
            })
            .unwrap();
        expect_input_ack(&peer, 0, false).await;
        send_input(&handler, &transport, 1);
        expect_input_ack(&peer, 1, false).await;
        send_input(&handler, &transport, 2);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), peer.receive())
                .await
                .is_err()
        );
        stop.send(()).unwrap();
        expect_input_ack(&peer, 2, true).await;
        assert!(handler.listeners.lock().is_empty());
        reply.send(()).unwrap();
        let response = receive_frame(&peer).await;
        assert_eq!(
            parse_header(&response),
            Some((RpcMessageTypes::Response, 7))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn bidi_disconnect_releases_both_the_input_and_the_pending_output_ack() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (peer, transport) = MemoryTransport::create();
        let transport = Arc::new(transport);
        let weak = Arc::downgrade(&transport);
        handler
            .clone()
            .process_bidir_streams_request(transport.clone(), 7, 1, 3, |input| {
                Box::pin(async move { Ok(input) })
            })
            .unwrap();
        let listener = handler.listeners.lock().get(&3).unwrap().clone();
        assert_eq!(
            parse_header(&peer.receive().await.unwrap()),
            Some((RpcMessageTypes::StreamAck, 3))
        );
        assert_eq!(
            parse_header(&peer.receive().await.unwrap()),
            Some((RpcMessageTypes::StreamMessage, 7))
        );
        handler.streams_handler.complete_test_ack(1, 7, 0, vec![]);
        send_input(&handler, &transport, 1);
        expect_input_ack(&peer, 1, false).await;
        let echo = receive_frame(&peer).await;
        assert_eq!(
            StreamMessage::decode(echo.as_slice()).unwrap().payload,
            vec![1]
        );
        // The echo is waiting for its own ACK, so only one more input can be staged.
        send_input(&handler, &transport, 2);
        expect_input_ack(&peer, 2, false).await;
        send_input(&handler, &transport, 3);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), peer.receive())
                .await
                .is_err()
        );
        assert_eq!(handler.streams_handler.pending_ack_count(), 1);
        drop(transport);
        drop(peer);
        tokio::time::timeout(Duration::from_secs(1), listener.closed())
            .await
            .unwrap();
        tokio::task::yield_now().await;
        assert!(handler.listeners.lock().is_empty());
        assert_eq!(handler.streams_handler.pending_ack_count(), 0);
        assert_eq!(handler.streams.available_permits(), MAX_STREAMS);
        assert!(
            weak.upgrade().is_none(),
            "the input generator still owns the transport"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn failed_input_open_releases_the_listener_and_reports_only_to_a_live_peer() {
        for disconnected in [false, true] {
            let handler = Arc::new(ServerMessagesHandler::new());
            let (writes, mut frames) = tokio::sync::mpsc::unbounded_channel();
            let transport = Arc::new(RecordingTransport {
                writes,
                disconnected,
                closed: CancellationToken::new(),
                hold_ack: None,
                fail_open: true,
            });
            handler
                .clone()
                .process_client_streams_request(transport, 7, 1, 3, |_| {
                    panic!("a failed open cannot start the procedure")
                })
                .unwrap();
            let open = frames.recv().await.unwrap();
            assert_eq!(parse_header(&open), Some((RpcMessageTypes::StreamAck, 3)));
            if !disconnected {
                let error = frames.recv().await.unwrap();
                assert_eq!(
                    parse_header(&error),
                    Some((RpcMessageTypes::RemoteErrorResponse, 7))
                );
                assert_eq!(RemoteError::decode(error.as_slice()).unwrap().error_code, 5);
            }
            assert!(frames.recv().await.is_none());
            assert!(handler.listeners.lock().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn half_close_during_ack_preserves_the_final_payload_and_reply() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (writes, mut frames) = tokio::sync::mpsc::unbounded_channel();
        let hold = Arc::new(tokio::sync::Notify::new());
        let transport = Arc::new(RecordingTransport {
            writes,
            disconnected: false,
            closed: CancellationToken::new(),
            hold_ack: Some(hold.clone()),
            fail_open: false,
        });
        handler
            .clone()
            .process_client_streams_request(transport.clone(), 7, 1, 3, |mut input| {
                Box::pin(async move {
                    let payload = input.next().await.unwrap();
                    assert!(input.next().await.is_none());
                    Ok(payload)
                })
            })
            .unwrap();
        frames.recv().await.unwrap();
        let data = StreamMessage {
            port_id: 1,
            sequence_id: 1,
            payload: vec![123],
            ..Default::default()
        };
        handler.notify_new_client_stream(transport.clone(), 3, data.encode_to_vec());
        let ack = frames.recv().await.unwrap();
        assert!(StreamMessage::decode(ack.as_slice()).unwrap().ack);
        let close = StreamMessage {
            closed: true,
            payload: vec![],
            ..data
        };
        handler.notify_new_client_stream(transport, 3, close.encode_to_vec());
        tokio::task::yield_now().await;
        hold.notify_one();
        let reply = tokio::time::timeout(Duration::from_secs(1), frames.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            Response::decode(reply.as_slice()).unwrap().payload,
            vec![123]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn an_early_reply_releases_a_live_sender_with_a_queued_or_late_item() {
        for queued in [true, false] {
            let handler = Arc::new(ServerMessagesHandler::new());
            let (peer, transport) = MemoryTransport::create();
            let transport = Arc::new(transport);
            handler
                .clone()
                .process_client_streams_request(transport.clone(), 7, 1, 3, |_| {
                    Box::pin(async { Ok(vec![7]) })
                })
                .unwrap();
            let item = StreamMessage {
                port_id: 1,
                sequence_id: 1,
                payload: vec![8],
                ..Default::default()
            };
            if queued {
                handler.notify_new_client_stream(transport.clone(), 3, item.encode_to_vec());
            }
            assert_eq!(
                parse_header(&peer.receive().await.unwrap()),
                Some((RpcMessageTypes::StreamAck, 3))
            );
            assert_eq!(
                parse_header(&peer.receive().await.unwrap()),
                Some((RpcMessageTypes::Response, 7))
            );
            if !queued {
                handler.notify_new_client_stream(transport.clone(), 3, item.encode_to_vec());
            }
            let closed = tokio::time::timeout(Duration::from_secs(1), peer.receive())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                StreamMessage::decode(closed.as_slice()).unwrap(),
                stream_ack(1, 3, 1, true)
            );
            assert!(handler.listeners.lock().is_empty());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_server_disconnect_stops_bounded_output_without_a_fallback_write() {
        for bidi in [true, false] {
            let handler = Arc::new(ServerMessagesHandler::new());
            let (writes, mut frames) = tokio::sync::mpsc::unbounded_channel();
            let transport = Arc::new(RecordingTransport {
                writes,
                disconnected: false,
                closed: CancellationToken::new(),
                hold_ack: None,
                fail_open: false,
            });
            let (output, source) = Generator::bounded(1, Duration::from_secs(30));
            let (started, ready) = oneshot_channel();
            let setup: ServerStreamsResponse = Box::pin(async move {
                started.send(()).unwrap();
                Ok(output)
            });
            if bidi {
                handler
                    .clone()
                    .process_bidir_streams_request(transport, 7, 1, 3, |_| setup)
                    .unwrap();
                frames.recv().await.unwrap();
            } else {
                handler
                    .clone()
                    .process_server_streams_request(transport, 7, 1, setup)
                    .unwrap();
            }
            frames.recv().await.unwrap();
            handler.streams_handler.complete_test_ack(1, 7, 0, vec![]);
            ready.await.unwrap();
            handler.disconnect();
            tokio::time::timeout(Duration::from_secs(1), source.closed())
                .await
                .unwrap();
            assert!(frames.recv().await.is_none());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn replacing_an_input_id_cannot_let_old_cleanup_remove_its_successor() {
        let handler = Arc::new(ServerMessagesHandler::new());
        let (peer, transport) = MemoryTransport::create();
        let transport = Arc::new(transport);
        let (dropped, released) = oneshot_channel();
        handler
            .clone()
            .process_client_streams_request(transport.clone(), 7, 1, 3, move |mut input| {
                Box::pin(async move {
                    assert!(input.next().await.is_none());
                    dropped.send(()).unwrap();
                    Ok(vec![])
                })
            })
            .unwrap();
        peer.receive().await.unwrap();
        handler
            .clone()
            .process_client_streams_request(transport.clone(), 8, 1, 3, |mut input| {
                Box::pin(async move { Ok(input.next().await.unwrap()) })
            })
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), released)
            .await
            .unwrap()
            .unwrap();
        let replacement = handler.listeners.lock().get(&3).unwrap().clone();
        handler.notify_new_client_stream(
            transport.clone(),
            3,
            StreamMessage {
                port_id: 1,
                sequence_id: 1,
                payload: vec![8],
                ..Default::default()
            }
            .encode_to_vec(),
        );
        let response = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let bytes = peer.receive().await.unwrap();
                if parse_header(&bytes) == Some((RpcMessageTypes::Response, 8)) {
                    break Response::decode(bytes.as_slice()).unwrap();
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(response.payload, vec![8]);
        tokio::time::timeout(Duration::from_secs(1), replacement.closed())
            .await
            .unwrap();
        assert!(handler.listeners.lock().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn disconnect_ends_idle_streams_without_waiting_for_a_producer() {
        for bounded in [false, true] {
            let (peer, transport) = MemoryTransport::create();
            let (generator, source) = if bounded {
                Generator::bounded(1, Duration::from_secs(30))
            } else {
                Generator::create()
            };
            let handler = StreamsHandler::new();
            let send = handler.send_streams_through_transport(Arc::new(transport), generator, 1, 7);
            tokio::pin!(send);
            assert!(futures::poll!(&mut send).is_pending());
            drop(peer);
            let result = tokio::time::timeout(Duration::from_secs(1), send)
                .await
                .unwrap();
            assert!(matches!(result, Err(CommonError::TransportWasClosed)));
            assert!(source.r#yield(vec![]).await.is_err());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn disconnect_releases_a_bounded_ack_before_the_delivery_deadline() {
        let (peer, transport) = MemoryTransport::create();
        let (generator, source) = Generator::bounded(1, Duration::from_secs(30));
        let encoded =
            Generator::from_generator(generator, |item: StreamMessage| Some(item.encode_to_vec()));
        source
            .yield_guarded(
                StreamMessage::default(),
                Arc::new(|| Box::pin(async { Ok(true) })),
            )
            .await
            .unwrap();
        let handler = Arc::new(StreamsHandler::new());
        let sender = handler.clone();
        let task = tokio::spawn(async move {
            sender
                .send_streams_through_transport(Arc::new(transport), encoded, 1, 7)
                .await
        });
        peer.receive().await.unwrap();
        assert_eq!(handler.pending_ack_count(), 1);
        drop(peer);
        let result = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(result, Err(CommonError::TransportWasClosed)));
        assert_eq!(handler.pending_ack_count(), 0);
    }

    #[test]
    fn acknowledgements_are_inline_and_ignore_unmatched_or_cancelled_listeners() {
        let handler = StreamsHandler::new();
        let ack = |sequence_id| {
            StreamMessage {
                message_identifier: build_message_identifier(RpcMessageTypes::StreamAck as u32, 7),
                port_id: 1,
                sequence_id,
                ack: true,
                ..Default::default()
            }
            .encode_to_vec()
        };
        let (first, mut first_rx) = oneshot_channel();
        let (second, mut second_rx) = oneshot_channel();
        let (cancelled, cancelled_rx) = oneshot_channel();
        drop(cancelled_rx);
        handler.ack_listeners.lock().extend([
            (ack_key(1, 7, 1), first),
            (ack_key(1, 7, 2), second),
            (ack_key(1, 7, 3), cancelled),
        ]);
        handler.message_acknowledged_by_peer(7, vec![255]);
        handler.message_acknowledged_by_peer(8, ack(1));
        assert_eq!(handler.pending_ack_count(), 3);
        handler.message_acknowledged_by_peer(7, ack(2));
        assert_eq!(second_rx.try_recv().unwrap(), ack(2));
        handler.message_acknowledged_by_peer(7, ack(2));
        handler.message_acknowledged_by_peer(7, ack(3));
        assert_eq!(handler.pending_ack_count(), 1);
        handler.message_acknowledged_by_peer(7, ack(1));
        assert_eq!(first_rx.try_recv().unwrap(), ack(1));
        assert_eq!(handler.pending_ack_count(), 0);
    }

    #[test]
    fn ack_listeners_are_keyed_by_port_message_and_sequence() {
        let handler = StreamsHandler::new();
        let (first, mut first_rx) = oneshot_channel();
        let (second, mut second_rx) = oneshot_channel();
        {
            let mut listeners = handler.ack_listeners.lock();
            listeners.insert(ack_key(1, 7, 1), first);
            listeners.insert(ack_key(2, 7, 1), second);
        }
        handler.complete_test_ack(2, 7, 1, vec![2]);
        assert_eq!(second_rx.try_recv().unwrap(), vec![2]);
        assert!(first_rx.try_recv().is_err());
        assert_eq!(handler.pending_ack_count(), 1);
    }
}
