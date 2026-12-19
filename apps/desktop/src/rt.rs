//! Where the network's work runs. On a Mac or a PC, a Tokio runtime of its own (net.rs); in a
//! browser, the page's one thread, its event loop and its clock: the same calls either way, so the
//! code that spawns, sleeps and times out doesn't care which.

#[cfg(not(target_family = "wasm"))]
pub use tokio::runtime::Runtime;
#[cfg(not(target_family = "wasm"))]
pub use tokio::task::JoinHandle;
#[cfg(not(target_family = "wasm"))]
pub use tokio::time::{sleep, timeout};

#[cfg(target_family = "wasm")]
pub use web::{JoinHandle, Runtime, sleep, timeout};

#[cfg(target_family = "wasm")]
mod web {
    use std::future::Future;
    use std::pin::Pin;
    use std::task::{Context, Poll};
    use std::time::Duration;

    use futures::FutureExt;
    use futures::channel::oneshot;

    /// The page's event loop, as Tokio's runtime is called.
    pub struct Runtime;

    impl Runtime {
        pub fn spawn<F>(&self, work: F) -> JoinHandle<F::Output>
        where
            F: Future + 'static,
            F::Output: 'static,
        {
            let (tx, rx) = oneshot::channel();
            wasm_bindgen_futures::spawn_local(async move {
                let _ = tx.send(work.await);
            });
            JoinHandle(rx)
        }
    }

    /// What a spawned future comes to, as Tokio's `JoinHandle` gives it.
    pub struct JoinHandle<T>(oneshot::Receiver<T>);

    #[derive(Debug)]
    pub struct JoinError;

    impl std::fmt::Display for JoinError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("task dropped")
        }
    }

    impl std::error::Error for JoinError {}

    impl<T> Future for JoinHandle<T> {
        type Output = Result<T, JoinError>;
        fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            self.0.poll_unpin(cx).map(|r| r.map_err(|_| JoinError))
        }
    }

    /// The page's `setTimeout`, awaited.
    pub async fn sleep(d: Duration) {
        let ms = d.as_millis().min(i32::MAX as u128) as i32;
        let promise = js_sys::Promise::new(&mut |resolve, _| {
            if let Some(w) = web_sys::window() {
                let _ = w.set_timeout_with_callback_and_timeout_and_arguments_0(&resolve, ms);
            }
        });
        let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
    }

    #[derive(Debug)]
    pub struct Elapsed;

    impl std::fmt::Display for Elapsed {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("deadline has elapsed")
        }
    }

    impl std::error::Error for Elapsed {}

    /// `work`, unless `d` passes first.
    pub async fn timeout<F: Future>(d: Duration, work: F) -> Result<F::Output, Elapsed> {
        let work = std::pin::pin!(work);
        let late = std::pin::pin!(sleep(d));
        match futures::future::select(work, late).await {
            futures::future::Either::Left((out, _)) => Ok(out),
            futures::future::Either::Right(_) => Err(Elapsed),
        }
    }
}
