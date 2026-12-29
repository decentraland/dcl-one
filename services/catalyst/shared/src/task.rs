//! Task spawning behind one boxed future type.
//!
//! `tokio::spawn` compiles tokio's task harness once per future type, in the
//! crate that names the future. Boxing the future first compiles it once here
//! for unit tasks and once per output type otherwise. `JoinHandle` semantics
//! (abort, panics surfacing as `JoinError`) are tokio's own.

use std::future::Future;
use std::pin::Pin;

use tokio::runtime::Handle;
use tokio::task::JoinHandle;
use tracing::Instrument;

/// A spawned future boxed to one type per output.
pub type BoxTask<T = ()> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// `tokio::spawn` for a task with no output.
#[track_caller]
pub fn spawn<F>(future: F) -> JoinHandle<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    spawn_boxed(Box::pin(future))
}

/// `tokio::spawn` for a task whose output the caller reads.
#[track_caller]
pub fn spawn_with<F, T>(future: F) -> JoinHandle<T>
where
    F: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    tokio::spawn(Box::pin(future) as BoxTask<T>)
}

/// Runs `work` in a task of its own, in the current span, and waits for it: a
/// caller that goes away meanwhile leaves no step undone. `None` when the
/// runtime stops first.
pub async fn finish<F, T>(work: F) -> Option<T>
where
    F: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    match spawn_with(work.in_current_span()).await {
        Ok(answer) => Some(answer),
        Err(error) => match error.try_into_panic() {
            Ok(panic) => std::panic::resume_unwind(panic),
            Err(_) => None,
        },
    }
}

/// `Handle::spawn` for a task with no output, on a chosen runtime.
#[track_caller]
pub fn spawn_on<F>(runtime: &Handle, future: F) -> JoinHandle<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    runtime.spawn(Box::pin(future) as BoxTask)
}

#[track_caller]
fn spawn_boxed(future: BoxTask) -> JoinHandle<()> {
    tokio::spawn(future)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn spawn_with_returns_the_output() {
        assert_eq!(spawn_with(async { 7 }).await.unwrap(), 7);
        spawn_on(&Handle::current(), async {}).await.unwrap();
    }

    #[tokio::test]
    async fn finish_does_its_work_for_a_caller_that_goes_away() {
        assert_eq!(finish(async { 7 }).await, Some(7));
        let (go, gone) = tokio::sync::oneshot::channel::<()>();
        let (done, was_done) = tokio::sync::oneshot::channel();
        let mut caller = Box::pin(finish(async move {
            gone.await.unwrap();
            done.send(()).unwrap();
        }));
        assert!(futures::poll!(caller.as_mut()).is_pending());
        drop(caller);
        go.send(()).unwrap();
        was_done.await.unwrap();
    }

    #[tokio::test]
    #[should_panic(expected = "work")]
    async fn finish_passes_a_panic_on() {
        finish(async { panic!("work") }).await;
    }

    #[tokio::test]
    async fn abort_and_panic_surface_as_join_errors() {
        let pending = spawn(std::future::pending());
        pending.abort();
        assert!(pending.await.unwrap_err().is_cancelled());
        let panicked = spawn(async { panic!("task") });
        assert!(panicked.await.unwrap_err().is_panic());
    }
}
