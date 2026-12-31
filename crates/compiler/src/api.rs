//! Named operations that hosts call with UTF-8 JSON input, returning UTF-8 JSON output.
//!
//! The native addon and the WebAssembly module expose this one dispatcher, so both runtimes
//! accept the same inputs and produce the same results.

#[cfg(feature = "compiler")]
use crate::compiler::handles;
use crate::error::Error;
use crate::internal::schedule::Executor;
use crate::js;

/// Serializes a failure with the TypeScript error class name and its structured diagnostics.
pub fn error_json(error: &Error) -> String {
    let mut output = String::from("{\"error\":{\"name\":");

    match error {
        Error::Css(diagnostics) => {
            js::write_string(&mut output, "Css.CompileError");
            output.push_str(",\"diagnostics\":[");

            for (index, diagnostic) in diagnostics.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }

                output.push_str("{\"code\":");
                js::write_string(&mut output, diagnostic.code.as_str());
                output.push_str(",\"message\":");
                js::write_string(&mut output, &diagnostic.message);
                output.push_str(",\"path\":[");

                for (index, part) in diagnostic.path.iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }

                    js::write_string(&mut output, part);
                }

                output.push_str("]}");
            }

            output.push(']');
        }
        #[cfg(feature = "compiler")]
        Error::Extract(extract) => {
            js::write_string(&mut output, "Source.ExtractError");
            output.push_str(",\"diagnostics\":[");

            for (index, diagnostic) in extract.diagnostics.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }

                output.push_str("{\"code\":");
                js::write_string(&mut output, diagnostic.code.as_str());
                output.push_str(",\"end\":");
                output.push_str(&diagnostic.end.to_string());
                output.push_str(",\"message\":");
                js::write_string(&mut output, &diagnostic.message);
                output.push_str(",\"source\":");
                js::write_string(&mut output, &diagnostic.source);
                output.push_str(",\"start\":");
                output.push_str(&diagnostic.start.to_string());
                output.push('}');
            }

            output.push(']');
        }
        Error::Conflict { source, .. } => {
            js::write_string(&mut output, "Stylesheets.ConflictError");
            output.push_str(",\"source\":");
            js::write_string(&mut output, source);
        }
        #[cfg(feature = "compiler")]
        Error::Native(_) => js::write_string(&mut output, "Native.CompileError"),
        #[cfg(feature = "compiler")]
        Error::StyleSheet(diagnostics) => {
            js::write_string(&mut output, "StyleSheet.CompileError");
            output.push_str(",\"diagnostics\":[");

            for (index, diagnostic) in diagnostics.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }

                output.push_str("{\"code\":");
                js::write_string(&mut output, diagnostic.code.as_str());
                output.push_str(",\"message\":");
                js::write_string(&mut output, &diagnostic.message);
                output.push_str(",\"path\":[");

                for (index, part) in diagnostic.path.iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }

                    js::write_string(&mut output, part);
                }

                output.push_str("]}");
            }

            output.push(']');
        }
        Error::StyleSheetSelection(_) => {
            js::write_string(&mut output, "StyleSheet.SelectionError");
        }
        Error::Syntax(_) => js::write_string(&mut output, "SyntaxError"),
        Error::Variants(_) => js::write_string(&mut output, "Variants.CompileError"),
        _ => js::write_string(&mut output, "Error"),
    }

    output.push_str(",\"message\":");
    js::write_string(&mut output, &error.text());
    output.push_str("}}");
    output
}

#[cfg(feature = "compiler")]
fn json(input: &str) -> Result<serde_json::Value, Error> {
    serde_json::from_str(input).map_err(|error| Error::Message(error.to_string()))
}

/// Runs a named operation. Unknown operations return an error result rather than failing.
pub fn call(operation: &str, input: &str) -> String {
    call_with(operation, input, None)
}

/// Runs a named operation like [`call`], with independent module work on the host's `executor`.
#[cfg_attr(
    not(feature = "compiler"),
    expect(
        unused_variables,
        reason = "Only graph compilation has independent work."
    )
)]
pub fn call_with(operation: &str, input: &str, executor: Option<Executor>) -> String {
    match operation {
        #[cfg(feature = "compiler")]
        "contract.dependencies" => json(input)
            .and_then(|input| handles::dependencies(&input))
            .unwrap_or_else(|error| error_json(&error)),
        "css.compile" => crate::wire::compile(input),
        #[cfg(feature = "compiler")]
        "css.transport" => json(input)
            .and_then(|input| handles::transport(&input))
            .unwrap_or_else(|error| error_json(&error)),
        #[cfg(feature = "compiler")]
        "graph.compile" => {
            handles::compile(input, executor).unwrap_or_else(|error| error_json(&error))
        }
        #[cfg(feature = "compiler")]
        "native.compile" => json(input)
            .and_then(|input| handles::native_compile(&input))
            .unwrap_or_else(|error| error_json(&error)),
        #[cfg(feature = "compiler")]
        "source.extract" => crate::compiler::internal::wire::extract(input),
        #[cfg(feature = "compiler")]
        "source.scan" => handles::scan(input, executor).unwrap_or_else(|error| error_json(&error)),
        #[cfg(feature = "compiler")]
        "transform.compile" => {
            // JSON text never holds a raw NUL, so a host can append the source after one and
            // pass it without escaping.
            let (options, source) = match input.split_once('\0') {
                Some((options, source)) => (options, Some(source)),
                None => (input, None),
            };

            json(options)
                .and_then(|options| handles::transform(&options, source))
                .unwrap_or_else(|error| error_json(&error))
        }
        "version" => crate::js::quote(env!("CARGO_PKG_VERSION")),
        _ => error_json(&Error::Message(format!("Unknown operation: {operation}"))),
    }
}
