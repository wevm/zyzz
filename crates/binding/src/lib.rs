//! Node-API adapter that exposes the Zyzz compiler to JavaScript hosts.
//!
//! Every export forwards to [`compiler::api::call`], which the WebAssembly module also
//! exposes, so both runtimes accept the same inputs and produce the same results.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(not(any(target_env = "musl", target_family = "wasm")))]
#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

use compiler::compiler::handles::Compiler;
use compiler::internal::schedule::Executor;
use napi::bindgen_prelude::{Either, Latin1String};
use napi_derive::napi;

/// Runs independent module work on threads. WebAssembly hosts share few threads between modules,
/// so they compile in turn.
const EXECUTOR: Option<Executor> = if cfg!(target_family = "wasm") {
    None
} else {
    Some(execute)
};

/// More threads than this mostly wait for the parts of a graph that compile in order.
const THREADS: usize = 8;

/// Runs jobs in order on threads that end with the call, and on the calling thread once `caller`
/// returns.
fn execute(jobs: usize, threads: usize, job: &(dyn Fn(usize) + Sync), caller: &mut dyn FnMut()) {
    // Counting processors reads files on Linux, and the count rarely changes. Small graphs skip
    // it, since one more thread costs a single processor little.
    static PROCESSORS: OnceLock<usize> = OnceLock::new();

    let threads = match threads.min(THREADS).min(jobs) {
        few @ 0..=2 => few,
        many => many.min(*PROCESSORS.get_or_init(|| {
            std::thread::available_parallelism().map_or(1, std::num::NonZero::get)
        })),
    };
    let next = AtomicUsize::new(0);
    let work = || {
        loop {
            let index = next.fetch_add(1, Ordering::Relaxed);

            if index >= jobs {
                break;
            }

            job(index);
        }
    };

    std::thread::scope(|scope| {
        for _ in 1..threads {
            // The calling thread finishes the work of threads that fail to start.
            let _ = std::thread::Builder::new().spawn_scoped(scope, work);
        }

        caller();
        work();
    });
}

/// Result text. ASCII is Latin-1 as well, which JavaScript copies without decoding. The
/// WebAssembly runtime ends Latin-1 text at its first NUL, which separates the engine's results.
type Text = Either<Latin1String, String>;

fn text(output: String) -> Text {
    if cfg!(not(target_family = "wasm")) && output.is_ascii() {
        Either::A(Latin1String::from(output))
    } else {
        Either::B(output)
    }
}

/// Converts a caught panic into an error result.
fn panicked(panic: &(dyn std::any::Any + Send)) -> String {
    let message = panic
        .downcast_ref::<&str>()
        .map(|message| (*message).to_owned())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "The compiler panicked.".to_owned());

    format!(
        "{{\"error\":{{\"name\":\"Error\",\"message\":{}}}}}",
        compiler::js::quote(&message)
    )
}

/// Runs a named compiler operation on UTF-8 JSON input and returns its UTF-8 JSON result.
///
/// A panic becomes an error result, so one failing module never aborts a development server.
#[napi]
pub fn call(operation: String, input: String) -> Text {
    text(
        std::panic::catch_unwind(move || compiler::api::call_with(&operation, &input, EXECUTOR))
            .unwrap_or_else(|panic| panicked(&*panic)),
    )
}

/// An incremental graph compiler. Its caches live as long as this object, and garbage collection
/// releases them.
#[napi]
pub struct Graph {
    inner: Compiler,
}

impl Default for Graph {
    fn default() -> Self {
        Self {
            inner: Compiler::new(EXECUTOR),
        }
    }
}

#[napi]
impl Graph {
    /// Creates a compiler with empty caches.
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Compiles one JSON graph snapshot, reusing unaffected work from earlier snapshots.
    ///
    /// A panic becomes an error result and discards the caches, which may be inconsistent.
    #[napi]
    pub fn compile(&mut self, input: String) -> Text {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let input = input;

            self.inner.compile(&input)
        }));

        text(result.unwrap_or_else(|panic| {
            self.inner = Compiler::new(EXECUTOR);
            panicked(&*panic)
        }))
    }
}

/// Reports the compiler crate version, which also checks that the binding loads.
#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}
