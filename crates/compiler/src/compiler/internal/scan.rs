//! Reads the imports and stylesheet signals of modules before a graph holds them.
//!
//! Hosts resolve imports and decide which modules join every graph from these records, so they
//! need no syntax trees of their own.

use std::fmt::Write as _;
use std::sync::{Arc, OnceLock};

use oxc_allocator::Allocator;
use oxc_ast::AstKind;
use oxc_ast::ast::{
    CallExpression, Expression, ImportDeclarationSpecifier, ObjectPropertyKind, PropertyKey,
    Statement,
};
use oxc_span::{GetSpan, Span};
use oxc_syntax::reference::ReferenceId;

use crate::compiler::graph::Map;
use crate::compiler::internal::syntax::{self, Parsed};
use crate::internal::schedule::{self, CONCURRENT, Executor};
use crate::js;

/// Exports of `zyzz/web` whose calls contribute shared rules.
const CONTRIBUTIONS: [&str; 15] = [
    "colorProfile",
    "counterStyle",
    "cssFunction",
    "customMedia",
    "fontFace",
    "fontFeatureValues",
    "fontPaletteValues",
    "global",
    "importCss",
    "keyframes",
    "layers",
    "namespace",
    "page",
    "positionTry",
    "viewTransition",
];

/// Scans every module, writing one record per module identity.
///
/// A record holds `imports`, the runtime static imports and re-exports as `[specifier, start,
/// end]` with UTF-16 offsets, `dynamic`, the literal specifiers of dynamic imports, `prologue`,
/// the end of the directive prologue or 0, `contributes`, whether the module may contribute
/// shared rules, and `interpolates`, whether an object key interpolates an expression.
pub(crate) fn modules(modules: &Map<Arc<str>>, executor: Option<Executor>) -> String {
    let sources: Vec<(&Arc<str>, &Arc<str>)> = modules.iter().collect();
    let records: Vec<OnceLock<String>> = sources.iter().map(|_| OnceLock::new()).collect();
    let job = |index: usize| {
        if let (Some((id, source)), Some(record)) = (sources.get(index), records.get(index)) {
            let _ = record.set(module(id, source));
        }
    };

    match executor {
        Some(executor) if sources.len() >= CONCURRENT => {
            executor(
                sources.len(),
                schedule::threads(sources.len()),
                &job,
                &mut || {},
            );
        }
        _ => (0..sources.len()).for_each(job),
    }

    let mut output = String::from("{\"modules\":{");

    for (index, ((id, _), record)) in sources.iter().zip(&records).enumerate() {
        if index > 0 {
            output.push(',');
        }

        js::write_string(&mut output, id);
        output.push(':');
        output.push_str(record.get().map_or("null", String::as_str));
    }

    output.push_str("}}");
    output
}

fn module(id: &str, source: &str) -> String {
    let allocator = Allocator::default();
    let parsed = syntax::parse(&allocator, source, id);
    let mut output = String::from("{\"imports\":[");
    let mut comma = false;

    for statement in &parsed.program.body {
        let Some((specifier, span)) = import(statement) else {
            continue;
        };

        if std::mem::replace(&mut comma, true) {
            output.push(',');
        }

        output.push('[');
        js::write_string(&mut output, specifier);
        let _ = write!(
            output,
            ",{},{}]",
            parsed.utf16(span.start),
            parsed.utf16(span.end)
        );
    }

    output.push_str("],\"dynamic\":[");
    comma = false;

    let mut interpolates = false;

    // Most modules have neither, and their text shows it without a walk.
    if source.contains("import") || source.contains("${") {
        for node in parsed.semantic.nodes().iter() {
            match node.kind() {
                AstKind::ImportExpression(node) => {
                    if let Expression::StringLiteral(specifier) = &node.source {
                        if std::mem::replace(&mut comma, true) {
                            output.push(',');
                        }

                        js::write_string(&mut output, &specifier.value);
                    }
                }
                AstKind::ObjectProperty(property) => {
                    interpolates |= property.computed
                        && matches!(
                            &property.key,
                            PropertyKey::TemplateLiteral(key) if !key.expressions.is_empty()
                        );
                }
                _ => {}
            }
        }
    }

    let prologue = parsed
        .program
        .directives
        .last()
        .map_or(0, |directive| parsed.utf16(directive.span.end));
    let _ = write!(
        output,
        "],\"contributes\":{},\"interpolates\":{interpolates},\"prologue\":{prologue}}}",
        contributes(&parsed)
    );

    output
}

/// The specifier of a static import or re-export that remains at runtime.
fn import<'a>(statement: &Statement<'a>) -> Option<(&'a str, Span)> {
    let (source, erased) = match statement {
        Statement::ExportAllDeclaration(node) => (&node.source, node.export_kind.is_type()),
        Statement::ExportFromDeclaration(node) => (
            &node.source,
            node.export_kind.is_type()
                || (!node.specifiers.is_empty()
                    && node
                        .specifiers
                        .iter()
                        .all(|specifier| specifier.export_kind.is_type())),
        ),
        Statement::ImportDeclaration(node) => (
            &node.source,
            node.import_kind.is_type()
                || node.specifiers.as_ref().is_some_and(|specifiers| {
                    !specifiers.is_empty()
                        && specifiers.iter().all(|specifier| {
                            matches!(
                                specifier,
                                ImportDeclarationSpecifier::ImportSpecifier(specifier)
                                    if specifier.import_kind.is_type()
                            )
                        })
                }),
        ),
        _ => return None,
    };

    (!erased).then(|| (source.value.as_str(), statement.span()))
}

/// Whether the module calls a stylesheet contribution or creates a configuration with layers.
/// Calls of other imports are candidates, since graphs follow their re-exports.
fn contributes(parsed: &Parsed<'_>) -> bool {
    let scoping = parsed.semantic.scoping();

    parsed
        .program
        .body
        .iter()
        .filter_map(|statement| match statement {
            Statement::ImportDeclaration(node) if !node.import_kind.is_type() => Some(node),
            _ => None,
        })
        .flat_map(|node| {
            node.specifiers
                .iter()
                .flatten()
                .map(|specifier| (node.source.value.as_str(), specifier))
        })
        .any(|(source, specifier)| {
            let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier else {
                return false;
            };
            let imported = specifier.imported.name();
            let configuration = imported == "Config";

            if specifier.import_kind.is_type()
                || match source {
                    "zyzz" => !configuration,
                    "zyzz/web" => !CONTRIBUTIONS.contains(&imported.as_str()),
                    _ => false,
                }
            {
                return false;
            }

            scoping
                .get_resolved_reference_ids(specifier.local.symbol_id())
                .iter()
                .any(|reference| called(parsed, *reference, configuration))
        })
}

/// Whether a reference is called, or for a `Config` import, creates a configuration with layers.
fn called(parsed: &Parsed<'_>, reference: ReferenceId, configuration: bool) -> bool {
    let nodes = parsed.semantic.nodes();
    let node = parsed.semantic.scoping().get_reference(reference).node_id();
    let span = nodes.get_node(node).kind().span();

    match nodes.parent_kind(node) {
        AstKind::CallExpression(call) => !configuration && call.callee.span() == span,
        AstKind::StaticMemberExpression(member) => {
            configuration
                && member.property.name == "create"
                && matches!(
                    nodes.parent_kind(nodes.parent_id(node)),
                    AstKind::CallExpression(call)
                        if call.callee.span() == member.span && layers(call)
                )
        }
        _ => false,
    }
}

fn layers(call: &CallExpression<'_>) -> bool {
    let Some(Expression::ObjectExpression(object)) = call
        .arguments
        .first()
        .and_then(|argument| argument.as_expression())
    else {
        return false;
    };

    object.properties.iter().any(|property| match property {
        ObjectPropertyKind::ObjectProperty(property) => match &property.key {
            PropertyKey::Identifier(key) => key.name == "layers",
            PropertyKey::StaticIdentifier(key) => key.name == "layers",
            PropertyKey::StringLiteral(key) => key.value == "layers",
            _ => false,
        },
        ObjectPropertyKind::SpreadProperty(_) => false,
    })
}
