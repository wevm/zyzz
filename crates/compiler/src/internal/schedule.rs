//! Runs one compilation's module work through an executor the host supplies.
//!
//! The compiler starts no threads itself. Hosts that can run work at once pass an [`Executor`],
//! and every result returns to its module's position, so output never depends on scheduling.

#[cfg(feature = "compiler")]
use std::sync::{Mutex, PoisonError};

/// Calls `job(index)` once for every index below `jobs`, on up to `threads` threads, and `caller`
/// first on the calling thread. Returns after the last call ends.
///
/// Jobs may wait for jobs of lower indexes, so an executor starts them in order.
pub type Executor =
    fn(jobs: usize, threads: usize, job: &(dyn Fn(usize) + Sync), caller: &mut dyn FnMut());

/// Fewer modules than this compile on the calling thread, which finishes them before others
/// start.
#[cfg(feature = "compiler")]
pub(crate) const CONCURRENT: usize = 16;

/// The threads worth starting for a number of modules. Each takes about 200 KB, so small projects
/// start one beside the calling thread.
#[cfg(feature = "compiler")]
pub(crate) fn threads(modules: usize) -> usize {
    (modules / 50).max(2)
}

/// Blocks until another job satisfies `ready`. Jobs wait for less than one module's work, so
/// waiting polls instead of parking the thread.
pub(crate) fn wait(ready: impl Fn() -> bool) {
    let mut polls = 0_u32;

    while !ready() {
        // WebAssembly without threads never waits, and yielding would import a WASI function that
        // its hosts leave out.
        if polls < 128 || cfg!(all(target_family = "wasm", not(target_feature = "atomics"))) {
            polls = polls.saturating_add(1);
            std::hint::spin_loop();
        } else {
            std::thread::yield_now();
        }
    }
}

/// A value one thread leaves for another, such as a module's syntax tree for the job that
/// transforms it.
#[cfg(feature = "compiler")]
pub(crate) struct Handoff<T>(Mutex<Option<Moved<T>>>);

#[cfg(feature = "compiler")]
struct Moved<T>(T);

#[cfg(feature = "compiler")]
#[expect(
    unsafe_code,
    reason = "Syntax trees use cells, so only this contract lets modules compile at once."
)]
// SAFETY: `Handoff::new` requires that no other thread uses what the value reaches while it is
// away, and the mutex orders the threads that hold it.
unsafe impl<T> Send for Moved<T> {}

#[cfg(feature = "compiler")]
impl<T> Handoff<T> {
    /// Wraps a value for the thread that takes it.
    ///
    /// # Safety
    ///
    /// Until the receiving thread is done with the value, no other thread may use anything
    /// unsynchronized that the value reaches, such as its arena or a cell.
    #[expect(
        unsafe_code,
        reason = "The caller proves that the value is not shared."
    )]
    pub(crate) unsafe fn new(value: T) -> Self {
        Self(Mutex::new(Some(Moved(value))))
    }

    /// Takes the value, once.
    pub(crate) fn take(&self) -> Option<T> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
            .map(|moved| moved.0)
    }
}
