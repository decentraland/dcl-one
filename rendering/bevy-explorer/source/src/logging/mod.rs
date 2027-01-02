//! The engine's tracing subscriber, in place of Bevy's `LogPlugin`: its level filter is
//! replaced while the client runs ([`runtime_filter`], `/log_filter`).

mod debug_panel;
mod runtime_filter;

#[cfg(not(target_arch = "wasm32"))]
use bevy::log::tracing_subscriber::{filter::Directive, fmt::writer::BoxMakeWriter};
#[cfg(target_arch = "wasm32")]
use bevy::log::tracing_subscriber::{layer::Context, registry::LookupSpan};
use bevy::{
    log::{
        tracing_subscriber::{layer::SubscriberExt, EnvFilter, Layer, Registry},
        BoxedLayer,
    },
    prelude::*,
};

pub(crate) use debug_panel::LogLevelsDebugPanelPlugin;
use runtime_filter::RuntimeFilter;

/// How the client logs from its first line.
pub struct Logging {
    /// The startup filter, in `EnvFilter` syntax: `/log_filter startup` restores it.
    pub filter: String,
    /// Layers beside the outputs that take every event the level filter passes: the benchmark
    /// log and the profiler.
    pub record_layer: Option<BoxedLayer>,
    /// The session log, written beside stderr without colours.
    #[cfg(not(target_arch = "wasm32"))]
    pub session_log: Option<BoxMakeWriter>,
}

impl Logging {
    /// Installs the global subscriber and the `log` bridge. Returns the handle that replaces the
    /// level filter.
    pub(crate) fn install(self) -> LogFilter {
        #[cfg(feature = "performance-profiler")]
        {
            let previous = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |info| {
                eprintln!("{}", tracing_error::SpanTrace::capture());
                previous(info);
            }));
        }

        let startup = EnvFilter::builder().parse_lossy(&self.filter);
        let startup_directives = startup.to_string();
        let filter = RuntimeFilter::new(startup);

        let subscriber = Registry::default()
            .with(self.record_layer)
            .with(filter.clone());
        #[cfg(feature = "performance-profiler")]
        let subscriber = subscriber.with(tracing_error::ErrorLayer::default());

        #[cfg(not(target_arch = "wasm32"))]
        {
            let stderr = bevy::log::tracing_subscriber::fmt::layer().with_writer(std::io::stderr);
            let session_log = self.session_log.map(|writer| {
                bevy::log::tracing_subscriber::fmt::layer()
                    .with_writer(writer)
                    .with_ansi(false)
            });
            // Bevy's renderer marks each frame for Tracy with an info event the outputs omit
            let subscriber = subscriber.with(stderr.and_then(session_log).with_filter(
                bevy::log::tracing_subscriber::filter::filter_fn(|metadata| {
                    metadata.fields().field("tracy.frame_mark").is_none()
                }),
            ));
            #[cfg(feature = "tracy")]
            let subscriber = subscriber.with(tracing_tracy::TracyLayer::default());
            set_global(subscriber);
        }
        #[cfg(target_arch = "wasm32")]
        {
            let config = tracing_wasm::WASMLayerConfigBuilder::new()
                .set_report_logs_in_timings(false)
                .build();
            set_global(subscriber.with(WebConsole(tracing_wasm::WASMLayer::new(config))));
        }

        LogFilter {
            current: startup_directives.clone(),
            startup: startup_directives,
            filter,
        }
    }
}

// User Timing entries live for the lifetime of the page and each worker.
// The event setting leaves span timings enabled, so forward only events.
// A per-layer filter would make every span callsite's interest `sometimes`.
#[cfg(target_arch = "wasm32")]
struct WebConsole(tracing_wasm::WASMLayer);

#[cfg(target_arch = "wasm32")]
impl<S> Layer<S> for WebConsole
where
    S: tracing::Subscriber + for<'a> LookupSpan<'a>,
{
    fn on_event(&self, event: &tracing::Event<'_>, ctx: Context<'_, S>) {
        self.0.on_event(event, ctx);
    }
}

fn set_global(subscriber: impl tracing::Subscriber + Send + Sync + 'static) {
    let logger_already_set = tracing_log::LogTracer::init().is_err();
    let subscriber_already_set = tracing::subscriber::set_global_default(subscriber).is_err();
    if logger_already_set {
        error!("Could not set the global logger: it is already set");
    }
    if subscriber_already_set {
        error!("Could not set the global tracing subscriber: it is already set");
    }
}

/// Whether a lossy parse of `directives` keeps any of them. One that keeps none turns every
/// target off, errors included.
#[cfg(not(target_arch = "wasm32"))]
pub fn has_valid_directive(directives: &str) -> bool {
    directives
        .split(',')
        .any(|directive| !directive.is_empty() && directive.parse::<Directive>().is_ok())
}

/// Refuses span and field directives (`target[span{field}]=level`), for the web: `EnvFilter`
/// tracks their spans behind locks that block, and a span on the page's main thread that waits
/// for one traps.
fn refuse_span_directives(directives: &str) -> Result<(), String> {
    if directives.contains('[') {
        return Err(format!(
            "invalid filter `{directives}`: the web takes no span or field directives (`[...]`), \
             because their locks can trap the page's main thread"
        ));
    }
    Ok(())
}

/// The level filter, replaced while the client runs.
#[derive(Resource, Clone)]
pub(crate) struct LogFilter {
    /// the startup filter's directives, as parsed
    startup: String,
    /// the current filter's directives, as parsed
    current: String,
    filter: RuntimeFilter,
}

impl LogFilter {
    pub(crate) fn startup(&self) -> &str {
        &self.startup
    }

    pub(crate) fn current(&self) -> &str {
        &self.current
    }

    /// Replaces the filter with `directives` (`RUST_LOG` syntax). Rejects the whole string on
    /// any invalid directive, and on the web on any span or field directive, and keeps the
    /// current filter. Runs on the engine's own thread, which may wait for the filter's lock.
    pub(crate) fn set(&mut self, directives: &str) -> Result<(), String> {
        if cfg!(target_arch = "wasm32") {
            refuse_span_directives(directives)?;
        }
        let filter = EnvFilter::builder()
            .parse(directives)
            .map_err(|e| format!("invalid filter `{directives}`: {e}"))?;
        self.apply(filter);
        Ok(())
    }

    /// Restores the startup filter.
    pub(crate) fn reset(&mut self) {
        self.apply(EnvFilter::builder().parse_lossy(&self.startup));
    }

    fn apply(&mut self, filter: EnvFilter) {
        self.current = filter.to_string();
        self.filter.replace(filter);
    }
}

#[cfg(test)]
mod tests {
    use bevy::log::tracing_subscriber::layer::SubscriberExt;

    use super::*;

    fn log_filter(startup: &str) -> LogFilter {
        let filter = EnvFilter::builder().parse_lossy(startup);
        LogFilter {
            startup: filter.to_string(),
            current: filter.to_string(),
            filter: RuntimeFilter::new(filter),
        }
    }

    /// Runs `test` under a subscriber filtered by `filter`'s live level filter.
    fn with_subscriber(filter: RuntimeFilter, test: impl FnOnce()) {
        let subscriber = Registry::default().with(filter);
        tracing::subscriber::with_default(subscriber, test);
    }

    fn comms_debug() -> bool {
        tracing::enabled!(target: "comms", tracing::Level::DEBUG)
    }

    fn scene_runner_info() -> bool {
        tracing::enabled!(target: "scene_runner", tracing::Level::INFO)
    }

    #[test]
    fn directives_replace_the_filter_and_startup_restores_it() {
        let mut filter = log_filter("info");
        with_subscriber(filter.filter.clone(), || {
            assert!(!comms_debug());
            filter.set("warn,comms=debug").unwrap();
            assert!(comms_debug());
            assert!(!scene_runner_info());
            filter.reset();
            assert!(!comms_debug());
            assert!(scene_runner_info());
            assert_eq!(filter.current(), filter.startup());
        });
    }

    #[test]
    fn an_invalid_directive_keeps_the_current_filter() {
        let mut filter = log_filter("info");
        with_subscriber(filter.filter.clone(), || {
            filter.set("comms=debug").unwrap();
            let current = filter.current().to_owned();
            assert!(filter.set("comms=loud").is_err());
            assert!(comms_debug());
            assert_eq!(filter.current(), current);
        });
    }

    #[test]
    fn span_and_field_directives_are_refused_for_the_web() {
        for directives in ["comms[connect]=debug", "info,[{scene}]=trace"] {
            assert!(refuse_span_directives(directives).is_err(), "{directives}");
        }
        assert!(refuse_span_directives("info,comms=debug").is_ok());
    }

    #[test]
    fn a_filter_is_valid_when_the_lossy_parse_keeps_a_directive() {
        for directives in ["", ",", "comms=loud", "comms=loud,av=noisy"] {
            assert!(!has_valid_directive(directives), "{directives}");
            let lossy = EnvFilter::builder().parse_lossy(directives);
            with_subscriber(RuntimeFilter::new(lossy), || {
                assert!(
                    !tracing::enabled!(target: "comms", tracing::Level::ERROR),
                    "{directives}"
                );
            });
        }
        for directives in ["off", "info", "comms=loud,av=debug", "comms[connect]=debug"] {
            assert!(has_valid_directive(directives), "{directives}");
        }
    }
}
