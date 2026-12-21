//! Wasm Pulse driver — the browser WebTransport counterpart to the native ENet driver.
//!
//! The browser has no ENet, so wasm speaks the server's WebTransport transport instead, behind the
//! identical byte boundary ([`PulseDriverChannels`]): reliable frames ride a length-framed
//! bidirectional QUIC stream, unreliable frames ride datagrams carrying a {channelId, seq} header.
//! Everything above the boundary (handshake, decode, foreign-player glue) is shared with native and
//! untouched — only this file differs. The framing here mirrors the server's `StreamFraming` /
//! `DatagramFraming` exactly, so the two ends agree on the wire.
//!
//! WebTransport is async and single-threaded here, so instead of native's dedicated OS thread this
//! runs a handful of `spawn_local` tasks on the JS event loop — one draining outbound frames, one
//! reading the reliable stream, one watching it for a failed write, one reading datagrams, one
//! awaiting session close — coordinated by a shared stop flag. The stop flag is flipped by driver
//! teardown (handle drop), a closed session, or the protocol layer dropping the link (which closes
//! the outbound channel); any of them unwinds all five tasks and closes the transport.

use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use bevy::log::{debug, warn};
use bevy::platform::time::Instant;
use futures_lite::future::or;
use futures_util::future::{select, Either};
use gloo_timers::future::TimeoutFuture;
use js_sys::{Promise, Reflect, Uint8Array};
use tokio::sync::mpsc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{spawn_local, JsFuture};
use web_sys::{
    ReadableStreamDefaultReader, WebTransport, WebTransportBidirectionalStream,
    WebTransportCloseInfo, WebTransportHash, WebTransportOptions, WritableStreamDefaultWriter,
};

use super::framing::{
    frame_datagram, frame_stream, StreamAssembler, CHANNEL_SEQUENCED, CHANNEL_UNSEQUENCED,
};
use super::transport::{
    FrameKind, PulseDisconnect, PulseDriverChannels, PulseFrame, PulseInbound, PulseReliability,
    PulseStatus, PulseTransportConfig, ServerBudgetMirror, UplinkReport, UplinkSnapshot,
};

/// How often the outbound pump wakes to re-check the stop flag when no frames are flowing, so a
/// teardown that only flips the flag (rather than closing the outbound channel) is still noticed.
const STOP_POLL_MS: u32 = 200;

/// How long the session may take to come up: the same 10 s the native driver allows the ENet
/// connect.
const CONNECT_TIMEOUT_MS: u32 = 10_000;

/// How many inbound datagrams the browser may queue before `read_datagrams` reads them. The
/// browser default is 1 and silently drops datagrams beyond it, so a burst of deltas sent in one
/// server tick would lose all but one, each loss costing a resync. Matches the inbound channel's
/// capacity.
const INCOMING_DATAGRAM_QUEUE: f64 = 1024.0;

/// The most reliable frames queued behind the network before the session counts as dead and closes,
/// so the client reconnects. A server that keeps the connection alive but stops reading the stream
/// never lets QUIC's idle timeout end it, and what is written meanwhile would pile up without end.
/// Well above the bursts a working session queues (a hitch here, a scene registering many files at
/// once). Chrome first takes about 1.3 MB of writes off this queue into its own buffer, so a
/// stalled session reaches the cap only after that and these: many minutes of the few small
/// reliable frames a second a small crowd sends, less with many players in view, whose resync
/// retries add reliable frames. A reconnect is the intended outcome either way.
const MAX_QUEUED_RELIABLE: f64 = 1024.0;

thread_local! {
    /// Settles a reliable write that failed: the stream's failure is what counts, and
    /// [`watch_reliable_stream`] acts on it. Never dropped while the worker runs, so no write
    /// in flight outlives it.
    static IGNORE_FAILURE: Closure<dyn FnMut(JsValue)> = Closure::new(|_| {});
    /// Reports a datagram that could not be sent: a dropped datagram is tolerable and expected, so
    /// the session stays. Closing the session fails the one in flight, so this is not a warning.
    static REPORT_DATAGRAM_FAILURE: Closure<dyn FnMut(JsValue)> = Closure::new(|err: JsValue| {
        debug!("pulse: webtransport datagram send failed (dropped): {err:?}");
    });
}

#[wasm_bindgen(module = "/src/pulse/datagram_reader.js")]
extern "C" {
    /// Calls `on_datagram` with each datagram until the session closes; see the JS for why the
    /// loop is there.
    #[wasm_bindgen(js_name = readDatagrams, catch)]
    async fn read_each_datagram(
        reader: &ReadableStreamDefaultReader,
        on_datagram: &Closure<dyn Fn(Uint8Array)>,
    ) -> Result<(), JsValue>;
}

pub(super) fn spawn(
    config: PulseTransportConfig,
    channels: PulseDriverChannels,
    stop: Arc<AtomicBool>,
) {
    // `connect_pulse` may run on a compute worker; the io pool drives this on the engine
    // worker's event loop, where the WebTransport lives.
    bevy::tasks::IoTaskPool::get()
        .spawn(async move {
            run(config, channels, stop).await;
        })
        .detach();
}

async fn run(config: PulseTransportConfig, channels: PulseDriverChannels, stop: Arc<AtomicBool>) {
    let PulseDriverChannels {
        outbound,
        inbound,
        status,
        uplink,
    } = channels;

    let _ = status.try_send(PulseStatus::Connecting);

    // Browsers only accept an HTTP/3 (`https`) WebTransport URL; bracket a bare IPv6 literal for the
    // authority.
    let url = format!("https://{}:{}/", format_host(&config.host), config.port);
    let transport = match open(&url, config.cert_hash.as_deref()) {
        Ok(transport) => transport,
        Err(err) => return fail(&status, format!("webtransport create failed: {err:?}")),
    };

    // `ready` resolves once the QUIC session + CONNECT handshake complete; a rejection here is
    // never-established → Failed (retryable), the same class as native's DNS/connect failures. So
    // is a handshake still pending after `CONNECT_TIMEOUT_MS`: the session is closed, and nothing
    // reports a disconnect for it, since no watcher is running yet.
    let ready = std::pin::pin!(JsFuture::from(transport.ready()));
    let timeout = std::pin::pin!(TimeoutFuture::new(CONNECT_TIMEOUT_MS));
    match select(ready, timeout).await {
        Either::Left((Ok(_), _)) => {}
        Either::Left((Err(err), _)) => {
            return fail(&status, format!("webtransport connect failed: {err:?}"))
        }
        Either::Right(_) => {
            transport.close();
            return fail(&status, "webtransport connect timed out".to_owned());
        }
    }
    let _ = status.try_send(PulseStatus::Connected);

    // The reliable channel is one client-opened bidi stream, full-duplex and length-framed both ways
    // (the server writes server→client reliable messages back on the same stream via `SendStream`).
    let stream = match JsFuture::from(transport.create_bidirectional_stream()).await {
        Ok(stream) => stream.unchecked_into::<WebTransportBidirectionalStream>(),
        Err(err) => return fail(&status, format!("webtransport open stream failed: {err:?}")),
    };
    let stream_writer = match stream.writable().get_writer() {
        Ok(writer) => writer,
        Err(err) => {
            return fail(
                &status,
                format!("webtransport stream writer failed: {err:?}"),
            )
        }
    };
    let stream_reader = stream
        .readable()
        .get_reader()
        .unchecked_into::<ReadableStreamDefaultReader>();

    let datagrams = transport.datagrams();
    datagrams.set_incoming_high_water_mark(INCOMING_DATAGRAM_QUEUE);
    let datagram_writer = match datagrams.writable().get_writer() {
        Ok(writer) => writer,
        Err(err) => {
            return fail(
                &status,
                format!("webtransport datagram writer failed: {err:?}"),
            )
        }
    };
    let datagram_reader = datagrams
        .readable()
        .get_reader()
        .unchecked_into::<ReadableStreamDefaultReader>();

    let transport = Rc::new(transport);

    // Reader tasks reassemble/forward inbound. Each closes the session (→ the watcher reports
    // Disconnected) when its stream ends or errors.
    spawn_local(read_stream(
        stream_reader,
        inbound.clone(),
        stop.clone(),
        transport.clone(),
    ));
    spawn_local(read_datagrams(
        datagram_reader,
        inbound,
        stop.clone(),
        transport.clone(),
    ));

    // The one place that reports Disconnected, mapping the session's application close code onto a
    // `PulseDisconnect` (mirrors native's ENet disconnect-data mapping).
    spawn_local(watch_closed(transport.clone(), status, stop.clone()));

    // A failed write shows as the reliable stream failing.
    spawn_local(watch_reliable_stream(
        stream_writer.closed(),
        stop.clone(),
        transport.clone(),
    ));

    // This task becomes the outbound pump.
    pump_outbound(
        outbound,
        Writers::new(stream_writer, datagram_writer),
        uplink,
        stop,
        transport,
    )
    .await;
}

/// Build the `WebTransport`, pinning the server cert by SHA-256 when a hash is supplied (dev
/// self-signed certs); otherwise default CA trust (production).
fn open(url: &str, cert_hash: Option<&[u8]>) -> Result<WebTransport, JsValue> {
    let options = WebTransportOptions::new();
    if let Some(hash) = cert_hash {
        let entry = WebTransportHash::new();
        entry.set_algorithm("sha-256");
        let value = Uint8Array::new_with_length(hash.len() as u32);
        value.copy_from(hash);
        entry.set_value_u8_array(&value);
        options.set_server_certificate_hashes(&[entry]);
    }
    WebTransport::new_with_options(url, &options)
}

/// What woke the outbound pump.
enum Wake {
    /// The next outbound frame; `None` once the protocol layer dropped the link.
    Frame(Option<PulseFrame>),
    /// The datagram writer has room for the waiting input; `false` if it failed instead.
    Room(bool),
    /// The stop poll.
    Poll,
}

/// Drain outbound frames onto the QUIC session without waiting on any write: reliable → the
/// length-framed bidi stream, unreliable → a {channelId, seq} datagram. Each wake takes every
/// queued frame. Reliable frames are all written at once, in order: the stream queues what the
/// network has not taken yet, [`watch_reliable_stream`] notices a failed write, and more than
/// [`MAX_QUEUED_RELIABLE`] queued closes the session. Of the inputs, each carrying the player's
/// whole state, only the newest is kept, and it is written once the datagram writer is empty;
/// until then a newer one replaces it. A teleport that goes drops an input queued before it unless
/// the writer can take the input first: sent after it, that pose would put the player back. Other
/// frames leave the input waiting. The two channels are not ordered against each other on the
/// wire, so this keeps only the order they are sent in.
///
/// The pump waits only for the next frame, for room to write a waiting input or for the stop poll,
/// so a stop is noticed within [`STOP_POLL_MS`] even while the network holds writes back. Returns
/// when the link closes or stop is set, then closes the session with `GRACEFUL`; if another task
/// closed it first, that close stands. Past [`MAX_QUEUED_RELIABLE`] it closes the session without
/// `GRACEFUL` instead, so the client reconnects.
async fn pump_outbound(
    mut outbound: mpsc::Receiver<PulseFrame>,
    mut writers: Writers,
    uplink: UplinkReport,
    stop: Arc<AtomicBool>,
    transport: Rc<WebTransport>,
) {
    // The newest input, waiting for the datagram writer to be empty.
    let mut waiting: Option<PulseFrame> = None;

    while !stop.load(Ordering::Relaxed) {
        // The block ends the pending `recv` before the drain below borrows `outbound` again.
        let wake = {
            let frame = async { Wake::Frame(outbound.recv().await) };
            let room = async {
                if waiting.is_some() {
                    Wake::Room(JsFuture::from(writers.datagram.ready()).await.is_ok())
                } else {
                    std::future::pending().await
                }
            };
            let timer = async {
                TimeoutFuture::new(STOP_POLL_MS).await;
                Wake::Poll
            };
            or(frame, or(room, timer)).await
        };

        let mut batch = Vec::new();
        match wake {
            Wake::Frame(Some(frame)) => {
                batch.push(frame);
                while let Ok(frame) = outbound.try_recv() {
                    batch.push(frame);
                }
            }
            // Outbound channel closed — the protocol layer dropped the link. Tear down.
            Wake::Frame(None) => break,
            // The datagram writer failed: nothing more goes out on it.
            Wake::Room(false) => waiting = None,
            Wake::Room(true) | Wake::Poll => {}
        }

        for frame in batch {
            match frame.kind {
                // Nothing held back here to withdraw.
                FrameKind::WithdrawTeleport => {}
                FrameKind::Input => waiting = Some(frame),
                FrameKind::Teleport => {
                    if !writers.flush_input(&mut waiting) && waiting.take().is_some() {
                        debug!("pulse: a teleport dropped the input queued before it");
                    }
                    writers.write(&frame);
                }
                _ => writers.write(&frame),
            }
        }
        if writers.queued_reliable() > MAX_QUEUED_RELIABLE {
            warn!(
                "pulse: over {MAX_QUEUED_RELIABLE} reliable messages queued behind the network; \
                 reconnecting"
            );
            teardown(&stop, &transport);
            return;
        }

        writers.flush_input(&mut waiting);
        if let Ok(mut report) = uplink.lock() {
            let (input_budget_overruns, discrete_budget_overruns) = writers.budget.overruns();
            *report = Some(UplinkSnapshot {
                unacknowledged_reliable: writers.queued_reliable() as usize,
                held_input: waiting.is_some(),
                input_budget_overruns,
                discrete_budget_overruns,
                ..UplinkSnapshot::default()
            });
        }
    }

    teardown_graceful(&stop, &transport);
}

/// The session's two outbound writers, and the sequences of its datagrams.
struct Writers {
    stream: WritableStreamDefaultWriter,
    datagram: WritableStreamDefaultWriter,
    /// Per-channel datagram sequence, mirroring the server's `DatagramSequencer` (wraps at u32).
    sequenced: u32,
    unsequenced: u32,
    /// The stream writer's `desiredSize` with nothing queued, read before the first write: the
    /// queue's length is how far below it the size is.
    stream_empty: f64,
    /// The servers' rate limits, to measure what the writer sends against them.
    budget: ServerBudgetMirror,
    started: Instant,
}

impl Writers {
    /// Takes the writers before anything is written to them. Chrome counts each queue in writes,
    /// with room for one, so both start at 1; another start is reported, since the reliable cap
    /// counts writes and only Chrome is supported.
    fn new(stream: WritableStreamDefaultWriter, datagram: WritableStreamDefaultWriter) -> Self {
        let empty = |writer: &WritableStreamDefaultWriter| writer.desired_size().ok().flatten();
        let (stream_empty, datagram_empty) = (empty(&stream), empty(&datagram));
        if stream_empty != Some(1.0) || datagram_empty != Some(1.0) {
            warn!(
                "pulse: webtransport writers start at desiredSize {stream_empty:?} (stream) and \
                 {datagram_empty:?} (datagrams), not 1"
            );
        }
        Self {
            stream,
            datagram,
            sequenced: 0,
            unsequenced: 0,
            stream_empty: stream_empty.unwrap_or(1.0),
            budget: ServerBudgetMirror::new(),
            started: Instant::now(),
        }
    }

    /// How many reliable writes are queued behind the network.
    fn queued_reliable(&self) -> f64 {
        match self.stream.desired_size() {
            Ok(Some(size)) => (self.stream_empty - size).max(0.0),
            _ => 0.0,
        }
    }

    /// Whether the datagram writer has room, as `ready()` decides it: with Chrome's room for one,
    /// that it holds nothing. Testing room any other way could leave the pump waking on a resolved
    /// `ready()` without writing, and never yielding.
    fn datagram_has_room(&self) -> bool {
        matches!(self.datagram.desired_size(), Ok(Some(size)) if size > 0.0)
    }

    /// Writes `frame` to the writer its reliability names, without waiting for it.
    fn write(&mut self, frame: &PulseFrame) {
        self.budget
            .on_queued(frame.kind, self.started.elapsed().as_secs_f64());
        let (channel, seq) = match frame.reliability {
            PulseReliability::Reliable => {
                send(&self.stream, &frame_stream(&frame.bytes), &IGNORE_FAILURE);
                return;
            }
            PulseReliability::UnreliableSequenced => {
                (CHANNEL_SEQUENCED, next_seq(&mut self.sequenced))
            }
            PulseReliability::UnreliableUnsequenced => {
                (CHANNEL_UNSEQUENCED, next_seq(&mut self.unsequenced))
            }
        };
        send(
            &self.datagram,
            &frame_datagram(channel, seq, &frame.bytes),
            &REPORT_DATAGRAM_FAILURE,
        );
    }

    /// Writes the `waiting` input if the datagram writer is empty; false, leaving it waiting, if
    /// not.
    fn flush_input(&mut self, waiting: &mut Option<PulseFrame>) -> bool {
        if !self.datagram_has_room() {
            return false;
        }
        if let Some(input) = waiting.take() {
            self.write(&input);
        }
        true
    }
}

/// Close the session when the reliable stream fails. The pump never waits on a write, so this is
/// where a failed one shows: the stream is a single ordered channel, so a failure is unrecoverable,
/// and the watcher then reports a retryable disconnect so the protocol layer reconnects. A failure
/// after stop is the session closing. So is one when the server or the network ends the session:
/// the browser fails the streams before `closed` settles, so this runs before [`watch_closed`]
/// sets the flag, and its close does nothing.
async fn watch_reliable_stream(
    closed: Promise,
    stop: Arc<AtomicBool>,
    transport: Rc<WebTransport>,
) {
    if let Err(err) = JsFuture::from(closed).await {
        if !stop.load(Ordering::Relaxed) {
            debug!("pulse: webtransport reliable stream failed: {err:?}");
            teardown(&stop, &transport);
        }
    }
}

/// Read the reliable bidi stream, reassemble length-framed messages, and forward each into the
/// shared inbound channel, stamped with the read that completed it.
async fn read_stream(
    reader: ReadableStreamDefaultReader,
    inbound: mpsc::Sender<PulseInbound>,
    stop: Arc<AtomicBool>,
    transport: Rc<WebTransport>,
) {
    let mut assembler = StreamAssembler::default();

    while !stop.load(Ordering::Relaxed) {
        let chunk = match read_chunk(&reader).await {
            Ok(Some(chunk)) => chunk,
            // Stream done or errored — the session is going away.
            Ok(None) | Err(_) => break,
        };
        // The first point this task sees the bytes. It runs on the engine worker's event loop, so
        // a long frame there delays the read itself; the stamp still leaves out the wait for the
        // next frame's drain.
        let received_at = Instant::now();

        assembler.append(&chunk);
        loop {
            match assembler.next_message() {
                // Waits for room rather than dropping: the decoder must see every reliable message
                // (each `PlayerLeft` above all), and holding the stream back is just flow control.
                Ok(Some(bytes)) => {
                    let _ = inbound
                        .send(PulseInbound {
                            bytes,
                            received_at,
                            reliable: true,
                        })
                        .await;
                }
                Ok(None) => break,
                Err(err) => {
                    // Unrecoverable framing — the stream's next boundary is lost; drop the session.
                    warn!("pulse: {err}");
                    teardown(&stop, &transport);
                    return;
                }
            }
        }
    }

    teardown(&stop, &transport);
}

/// Read inbound datagrams. Server→client datagrams are bare `ServerMessage`s (no transport header —
/// each already carries its own body sequence), so each chunk is forwarded as-is, stamped with
/// its read (see `read_stream`). Everything the browser has queued is read in one turn of the event
/// loop, so a client with long frames does not fall behind. The stop flag is not checked:
/// once it is set, some task closes the session, which ends the read.
async fn read_datagrams(
    reader: ReadableStreamDefaultReader,
    inbound: mpsc::Sender<PulseInbound>,
    stop: Arc<AtomicBool>,
    transport: Rc<WebTransport>,
) {
    let on_datagram = Closure::<dyn Fn(Uint8Array)>::new(move |chunk: Uint8Array| {
        let _ = inbound.try_send(PulseInbound::now(chunk.to_vec(), false));
    });
    // Done or errored, the session is going away.
    let _ = read_each_datagram(&reader, &on_datagram).await;

    teardown(&stop, &transport);
}

/// Await session close and report the single Disconnected. `closed` resolves with the close info on a
/// clean close (either side) and rejects on a transport error; either way we were connected, so it's
/// a Disconnect (not a Failed). The application close code — set when the server calls its
/// `Disconnect(reason)` — maps onto a [`PulseDisconnect`]; a transport error carries none, so it
/// defaults to `None` (retryable).
async fn watch_closed(
    transport: Rc<WebTransport>,
    status: mpsc::Sender<PulseStatus>,
    stop: Arc<AtomicBool>,
) {
    let reason = match JsFuture::from(transport.closed()).await {
        Ok(info) => PulseDisconnect::from_code(info.get_close_code().unwrap_or(0)),
        Err(_) => PulseDisconnect::None,
    };
    let _ = status.try_send(PulseStatus::Disconnected(reason));
    stop.store(true, Ordering::Relaxed);
}

/// Read one chunk from a reader: `Ok(Some(bytes))` for data, `Ok(None)` when the stream is done,
/// `Err` on a read error.
async fn read_chunk(reader: &ReadableStreamDefaultReader) -> Result<Option<Vec<u8>>, JsValue> {
    let result = JsFuture::from(reader.read()).await?;
    if Reflect::get(&result, &JsValue::from_str("done"))?
        .as_bool()
        .unwrap_or(false)
    {
        return Ok(None);
    }
    let value = Reflect::get(&result, &JsValue::from_str("value"))?;
    Ok(Some(value.dyn_into::<Uint8Array>()?.to_vec()))
}

/// Write one framed message to a QUIC writer (reliable stream or datagram) without waiting for it:
/// the writer queues it in order, and `on_failure` settles its rejection.
fn send(
    writer: &WritableStreamDefaultWriter,
    framed: &[u8],
    on_failure: &'static std::thread::LocalKey<Closure<dyn FnMut(JsValue)>>,
) {
    let chunk = Uint8Array::new_with_length(framed.len() as u32);
    chunk.copy_from(framed);
    on_failure.with(|on_failure| {
        let _ = writer.write_with_chunk(&chunk).catch(on_failure);
    });
}

fn next_seq(seq: &mut u32) -> u32 {
    let current = *seq;
    *seq = seq.wrapping_add(1);
    current
}

/// Stop the other tasks and close the session; the watcher observes `closed` resolving and reports
/// the disconnect. Idempotent — repeated calls just re-set the flag and re-close.
fn teardown(stop: &AtomicBool, transport: &WebTransport) {
    stop.store(true, Ordering::Relaxed);
    transport.close();
}

/// [`teardown`] for leaving on purpose: closes with the `GRACEFUL` application code so the server
/// can tell a deliberate exit from a dropped link (what the reference client sends over ENet).
fn teardown_graceful(stop: &AtomicBool, transport: &WebTransport) {
    stop.store(true, Ordering::Relaxed);
    let info = WebTransportCloseInfo::new();
    info.set_close_code(PulseDisconnect::GRACEFUL_CODE);
    transport.close_with_close_info(&info);
}

fn fail(status: &mpsc::Sender<PulseStatus>, message: String) {
    warn!("pulse: {message}");
    let _ = status.try_send(PulseStatus::Failed(message));
}

fn format_host(host: &str) -> String {
    // Bracket a bare IPv6 literal for the URL authority; leave hostnames / IPv4 as-is.
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    }
}
