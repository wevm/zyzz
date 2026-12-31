//! Rewrites extracted style calls into executable modules with CSS and source maps.
//!
//! Direct no-argument applications become props, other definitions become callables, and the
//! module's CSS keeps ordered composition with module-scoped class identities. Containment tests
//! over call ranges use sorted interval tables, so rewriting stays linear in the number of calls.

use std::borrow::Cow;
use std::fmt::Write as _;
use std::sync::Arc;

use indexmap::IndexMap;
use oxc_ast::AstKind;
use oxc_ast::ast::{
    Argument, ArrayExpressionElement, BindingPattern, Expression, ImportDeclarationSpecifier,
    ImportOrExportKind, ObjectExpression, ObjectPropertyKind, Program, PropertyKey, PropertyKind,
    Statement,
};
use oxc_semantic::Semantic;
use oxc_span::{GetSpan, Span};
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use smallvec::SmallVec;

use crate::compiler::internal::applications::{self, Application, Bound, Composed};
use crate::compiler::internal::contributions::Factory;
use crate::compiler::internal::expression::{self, unwrap};
use crate::compiler::internal::packed_styles;
use crate::compiler::internal::recipes;
use crate::compiler::internal::selections;
use crate::compiler::internal::statics::key_literal;
use crate::compiler::internal::syntax::Parsed;
use crate::compiler::internal::themes::{self, Output as ThemeOutput};
use crate::compiler::internal::wrappers;
use crate::compiler::internal::{dynamic, dynamics};
use crate::compiler::source::{Call, Extracted, ImportedApplication, KnownInput, RuntimeInput};
use crate::data::Data;
use crate::error::{Error, Result};
use crate::internal::token::{Composition, CssOutput, Reference};
use crate::internal::{identity, scheme};
use crate::js::{self, Utf16Index};
use crate::mapping::edits::Edits;
use crate::mapping::gen_mapping::{EncodedSourceMap, GenMapping, Mapping, Position};
use crate::mapping::magic_string::{MagicString, MapOptions};
use crate::runtime::recipe as runtime;
use crate::style::{Declaration, Label, NamedStyle, Rule};
use crate::web::css;
use crate::web::internal::class_name::{self, Registry, Units, Used, Visibility};
use crate::web::internal::combination;
use crate::web::internal::contributions;
use crate::web::internal::themes::{Resource, Scope, Shared};

/// Inputs of one module's web transform.
#[expect(
    clippy::struct_excessive_bools,
    reason = "Each flag is an independent host option."
)]
pub struct Options<'s, 'a> {
    /// Rewrites authoring calls. `false` emits CSS for unchanged source.
    pub compiler: bool,
    /// Composition for styles without their own mode.
    pub composition: Option<CssComposition>,
    /// Defining calls of the graph's theme scopes, by scope key.
    pub owners: Option<&'s Owners>,
    /// Class names of styles compiled elsewhere in the graph, by style identity.
    pub style_classes: Option<&'s FxHashMap<Arc<str>, Arc<str>>>,
    /// The host sorts the rules of every module into one stylesheet. Each rule then holds one
    /// line, and the CSS map stays empty, since no rule keeps its position.
    pub sorted: bool,
    /// Leaves both source maps empty, for hosts that read none.
    pub unmapped: bool,
    /// Exported wrapper folds of imported source modules, by import specifier.
    pub wrappers: Option<&'s wrappers::Imports>,
    /// Default CSS representation for styles without their own mode.
    pub css_output: Option<CssOutput>,
    /// Leaves token resources and scope rules to a graph that emits them once, returning
    /// [`Output::references`] instead.
    pub deferred_scopes: bool,
    /// Keeps live definitions for development updates.
    pub development: bool,
    /// An untyped host supplied a default CSS output that is neither atomic nor grouped, which
    /// the module's CSS compilation reports.
    pub invalid_css_output: bool,
    /// Portable module identity.
    pub module_id: &'s str,
    /// Content written as `0` in both source maps. A host that supplied the source separately
    /// restores it, so the text crosses the boundary once.
    pub placeholder: Option<&'a str>,
    /// Identity classes that selectors of a complete graph reference. Class lists then omit
    /// every other generated identity, while explicit ids remain. `None` keeps every identity.
    pub referenced: Option<&'s FxHashSet<Arc<str>>>,
    /// Emits the color-scheme selection classes. Defaults to the module's own scheme helpers.
    pub schemes: Option<bool>,
    /// What a graph knows to finish evaluating before other code reads it.
    pub settled: Option<&'s Settled>,
    /// Separates generated token rules for independently loaded modules.
    pub shared: Option<Shared>,
    /// Complete module text.
    pub source: &'a Arc<str>,
}

/// Evaluation order a graph proves, so reads of definitions never throw.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Settled {
    /// Whether no import leads back to the module, so importers run after its whole body.
    pub acyclic: bool,
    /// Local names of imports whose modules finish evaluating before the module body runs.
    pub imports: FxHashSet<Arc<str>>,
}

/// Defining calls of theme scopes, by scope key, in registration order.
pub type Owners = IndexMap<Arc<str>, themes::Owner, FxBuildHasher>;

/// Composition mode for compiled applications.
pub type CssComposition = Composition;

/// Executable module and stylesheet artifacts. TypeScript and JSX lowering belongs to the host.
#[derive(Debug)]
pub struct Output {
    /// Module-scoped class lists by definition name.
    pub classes: IndexMap<Arc<str>, String, FxBuildHasher>,
    /// Rewritten source.
    pub code: String,
    /// Ordered, unminified stylesheet text.
    pub css: String,
    /// Stylesheet map with authored selector and declaration locations.
    pub css_map: EncodedSourceMap,
    /// Rewritten-module map with original source content, as JSON.
    pub map: String,
    /// Token references whose resources [`Options::deferred_scopes`] left to the graph.
    pub references: Option<Arc<[Arc<Reference>]>>,
    /// Exact emitted rules, for collision diagnostics.
    pub rules: IndexMap<String, String, FxBuildHasher>,
    /// Generated token resources delivered beside this module's CSS.
    pub shared: Option<Vec<Resource>>,
    /// Shared rule names this module chose.
    pub units: Used,
    /// Scope classes by theme label.
    pub vars: IndexMap<Arc<str>, String, FxBuildHasher>,
    /// Folds of exported wrapper components, by export name.
    pub wrappers: Option<Arc<wrappers::Exports>>,
}

/// Whether two outputs serialize identically, comparing every record in order.
pub fn same(left: &Output, right: &Output) -> bool {
    left.code == right.code
        && left.css == right.css
        && left.map == right.map
        && left.css_map == right.css_map
        && left.references == right.references
        && left.classes.iter().eq(right.classes.iter())
        && left.rules.iter().eq(right.rules.iter())
        && left.units.iter().eq(right.units.iter())
        && left.vars.iter().eq(right.vars.iter())
        && left.shared == right.shared
        && left.wrappers == right.wrappers
}

fn message(text: &str) -> Error {
    Error::Message(text.to_owned())
}

/// Whether the module id names a TypeScript module, as `/\.[cm]?tsx?$/` tests.
fn typed(module_id: &str) -> bool {
    let Some(index) = module_id.rfind('.') else {
        return false;
    };
    let extension = &module_id[index + 1..];
    let extension = extension.strip_prefix(['c', 'm']).unwrap_or(extension);

    extension == "ts" || extension == "tsx"
}

/// Ranges sorted by start with the running maximum end, for strict containment queries.
struct Intervals {
    ends: Vec<u32>,
    starts: Vec<u32>,
}

impl Intervals {
    fn new(mut ranges: Vec<(u32, u32)>) -> Self {
        ranges.sort_unstable();

        let mut maximum = 0;
        let ends = ranges
            .iter()
            .map(|(_, end)| {
                maximum = maximum.max(*end);
                maximum
            })
            .collect();

        Self {
            ends,
            starts: ranges.into_iter().map(|(start, _)| start).collect(),
        }
    }

    /// Whether a range starting strictly before `start` ends at or after `end`. Call ranges nest
    /// or are disjoint, so such a range contains the query.
    fn contains(&self, start: u32, end: u32) -> bool {
        let count = self.starts.partition_point(|candidate| *candidate < start);

        count > 0
            && self
                .ends
                .get(count - 1)
                .is_some_and(|maximum| *maximum >= end)
    }
}

/// One folded or rewritten application of a definition call.
#[derive(Clone, Copy)]
struct Applied {
    end: u32,
    folded: bool,
}

struct Walker<'w, 'a> {
    applications: FxHashMap<u32, Applied>,
    calls: &'w FxHashMap<u32, &'w Call<'a>>,
    definitions: FxHashMap<u32, &'a ObjectExpression<'a>>,
    /// Spans of identifiers spelled like an import's local name or a generated `__zyzz` helper,
    /// the only names the rewrite looks up.
    identifiers: FxHashMap<&'a str, Vec<Span>>,
    /// Local names of the module's imports.
    imports: SmallVec<[&'a str; 8]>,
    unused_selections: FxHashSet<u32>,
}

impl<'a> Walker<'_, 'a> {
    fn identifier(&mut self, name: &'a str, span: Span) {
        if name.starts_with("__zyzz") || self.imports.contains(&name) {
            self.identifiers.entry(name).or_default().push(span);
        }
    }
}

impl<'a> Walker<'_, 'a> {
    /// Records nodes in entry order from the semantic node list, which also holds each node's
    /// parent, so no walk is needed.
    fn scan(&mut self, semantic: &oxc_semantic::Semantic<'a>) {
        let nodes = semantic.nodes();

        for node in nodes.iter() {
            let id = node.id();
            let kind = node.kind();
            // Only identifier reads and calls inspect their parent.
            let parent = (matches!(
                kind,
                AstKind::IdentifierReference(_) | AstKind::CallExpression(_)
            ) && nodes.parent_id(id) != id)
                .then(|| nodes.parent_kind(id));

            self.enter(kind, parent);
        }
    }

    fn enter(&mut self, kind: AstKind<'a>, parent: Option<AstKind<'a>>) {
        match kind {
            AstKind::VariableDeclarator(declarator) => {
                if let (Some(init), BindingPattern::ObjectPattern(pattern)) = (&declarator.init, &declarator.id)
                    && pattern.rest.is_none()
                    && pattern.properties.iter().all(|property| {
                        let name = match &property.key {
                            PropertyKey::StaticIdentifier(identifier) => Some(Cow::Borrowed(identifier.name.as_str())),
                            key => key_literal(key),
                        };
                        let variables =
                            matches!(&property.key, PropertyKey::StaticIdentifier(identifier) if identifier.name == "variables");

                        name.as_deref() != Some("themes") && !variables
                    })
                {
                    self.unused_selections.insert(unwrap(init).span().start);
                }
            }
            AstKind::IdentifierReference(identifier) => {
                // ESTree spells JSX element names as JSXIdentifier rather than Identifier.
                if !matches!(
                    parent,
                    Some(AstKind::JSXOpeningElement(_) | AstKind::JSXClosingElement(_) | AstKind::JSXMemberExpression(_))
                ) {
                    self.identifier(identifier.name.as_str(), identifier.span);
                }
            }
            AstKind::BindingIdentifier(identifier) => {
                self.identifier(identifier.name.as_str(), identifier.span);
            }
            AstKind::IdentifierName(identifier) => {
                self.identifier(identifier.name.as_str(), identifier.span);
            }
            AstKind::LabelIdentifier(identifier) => {
                self.identifier(identifier.name.as_str(), identifier.span);
            }
            AstKind::CallExpression(node) => {
                let Some(call) = self.calls.get(&node.span.start).filter(|call| call.end == node.span.end) else {
                    return;
                };
                let outer = match parent {
                    Some(AstKind::CallExpression(outer)) if outer.callee.span() == node.span && !outer.optional => {
                        Some(outer)
                    }
                    _ => None,
                };
                let folded = call.composition.is_some()
                    || (call.recipe.is_none() && call.slots.is_none() && outer.is_some_and(|outer| outer.arguments.is_empty()));
                let end = match outer {
                    Some(outer) if folded && call.composition.is_none() => outer.span.end,
                    _ => call.end,
                };

                self.applications.insert(call.start, Applied { end, folded });

                let mut argument = node.arguments.first().and_then(Argument::as_expression).map(unwrap);

                if let Some(Expression::ArrowFunctionExpression(arrow)) = argument {
                    argument = arrow.get_expression().map(unwrap);
                }

                if let Some(body) = call.body {
                    self.definitions.insert(call.start, body);
                } else if let Some(Expression::ObjectExpression(body)) = argument {
                    self.definitions.insert(call.start, body);
                }
            }
            _ => {}
        }
    }
}

/// A name unused by the module's identifiers, extended with `_` as the TypeScript compiler does.
fn unique(identifiers: &FxHashMap<&str, Vec<Span>>, base: &str) -> String {
    let mut name = base.to_owned();

    while identifiers.contains_key(name.as_str()) {
        name.push('_');
    }

    name
}

fn quote(value: &str) -> String {
    js::quote(value)
}

fn write_strings(output: &mut String, values: &[Arc<str>]) {
    output.push('[');

    for (index, value) in values.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }

        js::write_string(output, value);
    }

    output.push(']');
}

fn write_scalar(output: &mut String, value: &runtime::Scalar) {
    match value {
        runtime::Scalar::Number(number) => js::write_number(output, *number),
        runtime::Scalar::String(text) => js::write_string(output, text),
    }
}

fn write_axes(output: &mut String, recipe: &runtime::Definition) {
    js::write_object(
        output,
        recipe.axes.iter().map(|(axis, choices)| (&**axis, choices)),
        |output, choices| {
            write_strings(output, choices);
        },
    );
}

fn write_defaults(output: &mut String, recipe: &runtime::Definition) {
    js::write_object(
        output,
        recipe
            .defaults
            .iter()
            .map(|(axis, choice)| (&**axis, choice)),
        |output, choice| match choice {
            Some(choice) => js::write_string(output, choice),
            None => output.push_str("null"),
        },
    );
}

/// Writes a selector equivalent to `Recipe.create` for one unconditional recipe without payloads.
/// Its fixed axes read constant keys, so each call stays monomorphic.
fn write_selector(
    output: &mut String,
    recipe: &runtime::Definition,
    class_name: &str,
    typed: bool,
) {
    let parameter = if typed {
        ":Record<string,unknown>&import('zyzz').style.Options"
    } else {
        ""
    };
    let result = if typed { ":Record<string,unknown>" } else { "" };
    // A nonempty class list is always truthy, so only an override decides the join.
    let joined = if class_name.len() > 2 && class_name.starts_with('"') {
        format!("external?{class_name}+\" \"+external:{class_name}")
    } else {
        format!("external||{class_name}")
    };

    let _ = write!(
        output,
        "((input{parameter}={{}})=>{{const external=input.className,style=input.style,vars=input.vars,inline=vars?{{...vars,...style}}:style,className={joined},result{result}=inline?{{className,style:inline}}:{{className}};let value;"
    );

    for axis in recipe.axes.keys() {
        let mut key = String::new();

        js::write_string(&mut key, axis);
        let _ = write!(
            output,
            "value=Object.hasOwn(input,{key})?input[{key}]:void 0;"
        );

        if let Some(Some(fallback)) = recipe.defaults.get(axis) {
            output.push_str("if(value===void 0)value=");
            js::write_string(output, fallback);
            output.push(';');
        }

        output.push_str("if(value!==null&&value!==void 0)result[");
        js::write_string(output, &format!("data-{axis}"));
        output.push_str("]=String(value);");
    }

    output.push_str("return result})");
}

/// Writes a selector equivalent to `Recipe.create` for one unconditional class-selection recipe
/// without payloads. Each axis appends its precomputed choice class, so a call builds one class
/// string and writes no attributes.
fn write_class_selector(
    output: &mut String,
    recipe: &runtime::Definition,
    prefix: &str,
    class_name: &str,
    typed: bool,
) {
    let parameter = if typed {
        ":Record<string,unknown>&import('zyzz').style.Options"
    } else {
        ""
    };

    // An empty or absent class list starts empty, so each choice class keeps a leading space
    // that the join below removes.
    let listed = class_name.len() > 2 && class_name.starts_with('"');
    let initial = if listed { class_name } else { "\"\"" };

    let _ = write!(
        output,
        "((input{parameter}={{}})=>{{const external=input.className,style=input.style,vars=input.vars,inline=vars?{{...vars,...style}}:style;let value,className={initial};"
    );

    let positions = recipes::Positions::new(&recipe.axes);

    for (axis, choices) in recipe.axes.iter() {
        let mut key = String::new();

        js::write_string(&mut key, axis);
        let _ = write!(
            output,
            "value=Object.hasOwn(input,{key})?input[{key}]:void 0;"
        );

        if let Some(Some(fallback)) = recipe.defaults.get(axis) {
            output.push_str("if(value===void 0)value=");
            js::write_string(output, fallback);
            output.push(';');
        }

        // `String` matches the attribute value an attribute recipe would write.
        output.push_str("if(value!==null&&value!==void 0){value=String(value);className+=");

        let silent = recipe
            .silent
            .as_ref()
            .and_then(|silent| silent.get(axis))
            .map_or(&[][..], Vec::as_slice);

        for name in choices {
            if silent.contains(name) {
                continue;
            }

            let Some(class) = positions.class(prefix, axis, name, None) else {
                continue;
            };

            output.push_str("value===");
            js::write_string(output, name);
            output.push('?');
            js::write_string(output, &format!(" {class}"));
            output.push(':');
        }

        output.push_str("\"\"}");
    }

    if listed {
        output.push_str("if(external)className+=\" \"+external;");
    } else {
        let _ = write!(
            output,
            "className=className?className.slice(1):{class_name};if(external)className=className?className+\" \"+external:external;"
        );
    }

    output.push_str("return inline?{className,style:inline}:{className}})");
}

/// `JSON.stringify({ ...recipe, html })`, in the key order `Recipes.expand` builds.
fn write_recipe(output: &mut String, recipe: &runtime::Definition, html: bool) {
    output.push_str("{\"axes\":");
    write_axes(output, recipe);
    output.push_str(",\"defaults\":");
    write_defaults(output, recipe);

    if let Some(payloads) = &recipe.payloads {
        output.push_str(",\"payloads\":[");

        for (index, payload) in payloads.iter().enumerate() {
            if index > 0 {
                output.push(',');
            }

            output.push_str("{\"axis\":");
            js::write_string(output, &payload.axis);
            output.push_str(",\"choice\":");
            js::write_string(output, &payload.choice);
            output.push_str(",\"slots\":[");

            for (index, slots) in payload.slots.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }

                js::write_object(
                    output,
                    slots.iter().map(|(field, slot)| (&**field, slot)),
                    |output, slot| {
                        js::write_string(output, slot);
                    },
                );
            }

            output.push_str("]}");
        }

        output.push(']');

        if let Some(defaults) = &recipe.default_payloads {
            output.push_str(",\"defaultPayloads\":");
            js::write_object(
                output,
                defaults.iter().map(|(axis, values)| (&**axis, values)),
                |output, values| {
                    js::write_object(
                        output,
                        values.iter().map(|(field, value)| (&**field, value)),
                        write_scalar,
                    );
                },
            );
        }
    }

    if let Some(conditions) = &recipe.conditions {
        output.push_str(",\"conditions\":");
        write_strings(output, conditions);
    }

    output.push_str(",\"html\":");
    output.push_str(if html { "true" } else { "false" });
    output.push('}');
}

/// The JSON-encoded string, or `undefined` spelled by `JSON.stringify` inside a template.
fn json_class(classes: &IndexMap<Arc<str>, String, FxBuildHasher>, name: &str) -> String {
    classes
        .get(name)
        .map_or_else(|| "undefined".to_owned(), |value| quote(value))
}

/// The declared type of a recipe callable.
fn recipe_type(call: &Call<'_>, recipe: &runtime::Definition, html: bool) -> String {
    let axes: Vec<String> = recipe
        .axes
        .iter()
        .map(|(axis, choices)| {
            let choices: Vec<String> = choices
                .iter()
                .map(|choice| {
                    let signature = call
                        .recipe_types
                        .as_ref()
                        .and_then(|types| types.get(axis))
                        .and_then(|types| types.get(choice));

                    match signature {
                        Some(signature) if !signature.is_empty() => {
                            format!("{}:(values:{signature})=>{{}}", quote(choice))
                        }
                        _ => format!("{}:{{}}", quote(choice)),
                    }
                })
                .collect();

            format!("{}:{{{}}}", quote(axis), choices.join(";"))
        })
        .collect();
    let conditions = recipe.conditions.as_ref().map(|conditions| {
        conditions
            .iter()
            .map(|name| format!("{}:unknown", quote(name)))
            .collect::<Vec<_>>()
            .join(";")
    });
    let conditions = match conditions {
        Some(conditions) if !conditions.is_empty() => {
            format!(";conditions:{{{conditions}}}")
        }
        _ => String::new(),
    };
    let output = if html { ",\"html\"" } else { "" };
    let selection = if recipe.prefix.is_some() {
        "selection:'class';"
    } else {
        ""
    };

    format!(
        "import('zyzz').variants.ReturnType<{{{selection}variants:{{{}}}{conditions}}}{output}>",
        axes.join(";")
    )
}

/// The declared type of an erased or unread definition.
fn return_type(call: &Call<'_>, html: bool) -> String {
    if let Some(recipe) = &call.recipe {
        return recipe_type(call, recipe, html);
    }

    match (&call.slots, html) {
        (Some(_), html) => format!(
            "import('zyzz').style.Dynamic<{}{}>",
            call.values_type.as_deref().unwrap_or_default(),
            if html { ",'html'" } else { "" }
        ),
        (None, true) => "import('zyzz').style.ReturnType<'html'>".to_owned(),
        (None, false) => "import('zyzz').style.ReturnType".to_owned(),
    }
}

/// One attribute that a folded recipe application selects.
#[derive(Debug)]
enum Choice {
    /// A literal selection or the axis default, as quoted text.
    Constant(String),
    /// An authored value that is never empty, and whether it is always a string.
    Scalar(Span, bool),
    /// An authored value that can be empty, with the axis default as quoted text.
    Nullable(Span, Option<String>),
}

/// The choices of a recipe application by attribute name, in definition order.
type Choices = SmallVec<[(String, Choice); 4]>;

/// The attributes a recipe application selects, or `None` when its values object is not a plain
/// literal of axes whose values the fold can reorder.
///
/// The selector reads axes in definition order, while an object literal evaluates in authored
/// order. Each value must be a literal, a read of a module or local binding, or a negation or
/// strict comparison of them, since member reads can run getters. Where both orders agree and
/// `rewritten` is absent, so the caller writes the rewritten text of values, a value can also be
/// any expression with a string or boolean result. A value that can be nullish must be a binding
/// read, which the fold repeats.
fn recipe_choices(
    values: &ObjectExpression<'_>,
    recipe: &runtime::Definition,
    semantic: &Semantic<'_>,
    rewritten: Option<&FxHashMap<&str, Vec<Span>>>,
) -> Option<Choices> {
    let mut authored: FxHashMap<&str, &Expression<'_>> = FxHashMap::default();
    let mut previous = None;
    let mut ordered = rewritten.is_none();

    for property in &values.properties {
        let ObjectPropertyKind::ObjectProperty(property) = property else {
            return None;
        };

        if property.computed || property.method || property.kind != PropertyKind::Init {
            return None;
        }

        let key = match &property.key {
            PropertyKey::StaticIdentifier(identifier) => identifier.name.as_str(),
            PropertyKey::StringLiteral(literal) => literal.value.as_str(),
            _ => return None,
        };
        let position = recipe.axes.keys().position(|axis| **axis == *key)?;

        ordered &= previous.is_none_or(|previous| previous < position);
        previous = Some(position);

        if authored.insert(key, &property.value).is_some() {
            return None;
        }
    }

    let mut output = Choices::new();

    for axis in recipe.axes.keys() {
        let fallback = recipe.defaults.get(axis).cloned().flatten();
        let choice = match authored.get(&**axis).map(|value| unwrap(value)) {
            None => fallback.as_deref().map(quote).map(Choice::Constant),
            Some(Expression::NullLiteral(_)) => None,
            Some(Expression::StringLiteral(literal)) => {
                Some(Choice::Constant(quote(&literal.value)))
            }
            Some(Expression::BooleanLiteral(literal)) => {
                Some(Choice::Constant(format!("\"{}\"", literal.value)))
            }
            Some(Expression::TemplateLiteral(template)) if template.expressions.is_empty() => Some(
                Choice::Constant(quote(template.quasis.first()?.value.cooked.as_deref()?)),
            ),
            Some(value) => {
                let scalar = expression::scalar(value);
                let in_place = ordered && scalar.is_some();

                if !in_place
                    && !expression::reorderable(value, semantic, &|name| {
                        rewritten.is_some_and(|rewritten| rewritten.contains_key(name))
                    })
                {
                    return None;
                }

                Some(if scalar.is_some() || !nullable(value) {
                    Choice::Scalar(value.span(), scalar == Some(true))
                } else {
                    Choice::Nullable(value.span(), fallback.as_deref().map(quote))
                })
            }
        };

        if let Some(choice) = choice {
            output.push((format!("data-{axis}"), choice));
        }
    }

    Some(output)
}

/// The props of a folded recipe application, reading each authored value through `text`.
fn recipe_props(
    class_name: &str,
    choices: &Choices,
    mut text: impl FnMut(Span) -> String,
) -> String {
    let mut output = format!("({{className:{class_name}");

    for (name, choice) in choices {
        output.push(',');
        js::write_string(&mut output, name);
        output.push(':');

        let _ = match choice {
            Choice::Constant(value) => write!(output, "{value}"),
            Choice::Nullable(span, fallback) => {
                let text = text(*span);

                match fallback {
                    Some(fallback) => write!(
                        output,
                        "({text})===void 0?{fallback}:({text})===null?void 0:String({text})"
                    ),
                    None => write!(output, "({text})==null?void 0:String({text})"),
                }
            }
            Choice::Scalar(span, true) => write!(output, "({})", text(*span)),
            Choice::Scalar(span, false) => write!(output, "String({})", text(*span)),
        };
    }

    output.push_str("})");
    output
}

/// Whether a reorderable expression can evaluate to `null` or `undefined`.
fn nullable(expression: &Expression<'_>) -> bool {
    match unwrap(expression) {
        Expression::ParenthesizedExpression(inner) => nullable(&inner.expression),
        Expression::BinaryExpression(_)
        | Expression::BooleanLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::StringLiteral(_)
        | Expression::UnaryExpression(_) => false,
        _ => true,
    }
}

/// Each field of a bound application with its text before and after the authored value.
type BoundFields = SmallVec<[(String, &'static str, Span); 4]>;

/// The fields a dynamic application folds with, or `None` when its values object is not a plain
/// literal naming every slot once.
fn bound_fields(
    application: &Bound<'_>,
    slots: &dynamic::Slots,
    properties: &js::Record<&str>,
) -> Option<BoundFields> {
    let mut fields = BoundFields::new();
    let mut seen: FxHashSet<&str> = FxHashSet::default();

    if properties.is_empty() {
        return None;
    }

    for property in &application.values.properties {
        let ObjectPropertyKind::ObjectProperty(property) = property else {
            return None;
        };

        if property.computed || property.method || property.kind != PropertyKind::Init {
            return None;
        }

        let key = match &property.key {
            PropertyKey::StaticIdentifier(identifier) => identifier.name.as_str(),
            PropertyKey::StringLiteral(literal) => literal.value.as_str(),
            _ => return None,
        };
        let slot = slots.get(key)?;

        if !seen.insert(key) {
            return None;
        }

        // A value that is never empty never takes the empty value's fallback.
        let filled = filled(&property.value);

        fields.push(match properties.get(key) {
            Some(target) => (
                format!("{}:(", quote(target)),
                if filled { ")" } else { ")||\"unset\"" },
                property.value.span(),
            ),
            None => (
                format!("{}:`${{(", quote(&slot.name)),
                if filled { ")}`" } else { ")}`||\" \"" },
                property.value.span(),
            ),
        });
    }

    (fields.len() == slots.len()).then_some(fields)
}

/// Whether an expression always evaluates to a non-empty string: a string or template whose
/// static text is not empty.
fn filled(expression: &Expression<'_>) -> bool {
    match unwrap(expression) {
        Expression::ParenthesizedExpression(inner) => filled(&inner.expression),
        Expression::StringLiteral(literal) => !literal.value.is_empty(),
        Expression::TemplateLiteral(template) => template.quasis.iter().any(|quasi| {
            quasi
                .value
                .cooked
                .as_ref()
                .is_some_and(|text| !text.is_empty())
        }),
        _ => false,
    }
}

/// Folds a dynamic application into its props, writing each field that fills one declaration to
/// that property and each other field to its private variable.
///
/// Values keep their authored text and order, so edits inside them still apply. An empty string
/// writes `unset` to a property, the value a declaration takes when its variable is invalid at
/// computed-value time, and a space to a variable, as the generated callable does. A value that is
/// never empty, such as a template with static text, writes no fallback. The emitted rule still
/// reads the variable of an inlined field, which no folded application assigns.
fn fold_bound(
    module: &mut Edits<'_>,
    source: &str,
    application: &Bound<'_>,
    fields: &BoundFields,
    class_name: &str,
) -> Result<()> {
    let callee = source
        .get(application.start as usize..application.callee_end as usize)
        .unwrap_or_default();
    let mut previous = application.start;
    let mut closing = "";

    for (index, (opening, close, value)) in fields.iter().enumerate() {
        let mut text = String::with_capacity(callee.len() + class_name.len() + opening.len() + 24);

        if index == 0 {
            if application.initialized {
                text.push('(');
            } else {
                // Keep a callable guard so bundlers also keep failures before initialization.
                let _ = write!(text, "({callee}?");
            }

            let _ = write!(text, "{{className:{class_name},style:{{");
        } else {
            text.push_str(closing);
            text.push(',');
        }

        text.push_str(opening);
        module.overwrite(previous, value.start, text)?;
        previous = value.end;
        closing = close;
    }

    let suffix = if application.initialized {
        format!("{closing}}}}})")
    } else {
        format!("{closing}}}}}:{callee}())")
    };

    module.overwrite(previous, application.end, suffix)
}

/// Whether a selection equals a choice name. Boolean choices also match booleans, as the
/// attribute a recipe writes for `true` reads `"true"`.
fn write_choice_test(output: &mut String, value: &str, name: &str) {
    if name == "true" || name == "false" {
        let _ = write!(output, "{value}==={name}||");
    }

    let _ = write!(output, "{value}===");
    js::write_string(output, name);
}

/// Authored axes and values of a class-selection recipe application.
type ClassFields<'a> = SmallVec<[(&'a str, &'a Expression<'a>); 4]>;

/// The axes a class-selection recipe application selects, with each value, in authored
/// order, or `None` when its values object is not a plain literal of distinct axes. Choice names a
/// non-string selection could stringify to also keep the call.
fn recipe_classes<'a>(
    application: &Bound<'a>,
    recipe: &runtime::Definition,
) -> Option<ClassFields<'a>> {
    recipe.prefix.as_ref()?;

    let mut fields: ClassFields<'a> = SmallVec::new();

    for property in &application.values.properties {
        let ObjectPropertyKind::ObjectProperty(property) = property else {
            return None;
        };

        if property.computed || property.method || property.kind != PropertyKind::Init {
            return None;
        }

        let key = match &property.key {
            PropertyKey::StaticIdentifier(identifier) => identifier.name.as_str(),
            PropertyKey::StringLiteral(literal) => literal.value.as_str(),
            _ => return None,
        };

        if !recipe.axes.contains_key(key) || fields.iter().any(|(seen, _)| *seen == key) {
            return None;
        }

        fields.push((key, &property.value));
    }

    // A number or other value would stringify to a numeric choice name.
    let numeric = recipe
        .axes
        .values()
        .flatten()
        .any(|name| name.parse::<f64>().is_ok() || name.trim() != &**name);

    (!numeric).then_some(fields)
}

/// Folds a class-selection recipe application spread alone onto a DOM element into a constant
/// `className` or one selector call. Literal values fold into the class list, and each other
/// value stays in place as an argument, in authored order, so rewrites inside it still apply.
/// Returns `false` when the selection cannot plan the class list, which `fold_classes` folds.
fn select_classes(
    module: &mut Edits<'_>,
    application: &Bound<'_>,
    fields: &[(&str, &Expression<'_>)],
    recipe: &runtime::Definition,
    class_name: &str,
    helpers: &mut selections::Helpers<'_>,
) -> Result<bool> {
    let values: SmallVec<[(&str, Option<selections::Literal>); 4]> = fields
        .iter()
        .map(|(key, value)| (*key, selections::literal(value)))
        .collect();
    let Some(applied) = selections::application(class_name, recipe, &values, helpers) else {
        return Ok(false);
    };
    let spread = application.spread;

    match applied {
        selections::Applied::Constant(classes) => {
            let mut text = String::from("className={");

            js::write_string(&mut text, &classes);
            text.push('}');
            module.overwrite(spread.start, spread.end, text)?;
        }
        selections::Applied::Call(name) => {
            let mut text = format!("className={{{name}(");
            let mut previous = spread.start;

            for ((_, value), (_, literal)) in fields.iter().zip(&values) {
                if literal.is_some() {
                    continue;
                }

                let span = value.span();

                if previous != spread.start {
                    text.push(',');
                }

                module.overwrite(previous, span.start, std::mem::take(&mut text))?;
                previous = span.end;
            }

            module.overwrite(previous, spread.end, ")}")?;
        }
    }

    Ok(true)
}

/// Folds a class-selection recipe application spread alone onto a DOM element into one
/// `className` expression. Each authored value stays in place, in authored order, so rewrites
/// inside it still apply, and is read once into `value`. Omitted axes contribute their default
/// class to the constant prefix. Only applications after initialization fold.
fn fold_classes(
    module: &mut Edits<'_>,
    application: &Bound<'_>,
    fields: &[(&str, &Expression<'_>)],
    recipe: &runtime::Definition,
    class_name: &str,
    value: &str,
) -> Result<()> {
    let Some(prefix) = &recipe.prefix else {
        return Ok(());
    };
    let silent = |axis: &str, choice: &str| {
        recipe
            .silent
            .as_ref()
            .and_then(|silent| silent.get(axis))
            .is_some_and(|names| names.iter().any(|name| **name == *choice))
    };
    let positions = recipes::Positions::new(&recipe.axes);
    let class = |axis: &str, choice: &str| {
        (!silent(axis, choice))
            .then(|| positions.class(prefix, axis, choice, None))
            .flatten()
    };
    let mut constant = String::from(class_name);

    for (axis, _) in recipe.axes.iter() {
        if fields.iter().any(|(key, _)| *key == &**axis) {
            continue;
        }

        if let Some(Some(fallback)) = recipe.defaults.get(axis)
            && let Some(name) = class(axis, fallback)
        {
            constant.push(' ');
            constant.push_str(&name);
        }
    }

    let mut text = String::from("className={");

    js::write_string(&mut text, constant.trim_start());

    let mut previous = application.spread.start;

    for (axis, expression) in fields {
        let span = expression.span();

        let _ = write!(text, "+(({value}=(");
        module.overwrite(previous, span.start, std::mem::take(&mut text))?;
        previous = span.end;
        text.push_str("))===void 0?");

        let fallback = recipe
            .defaults
            .get(axis)
            .and_then(Option::as_deref)
            .and_then(|fallback| class(axis, fallback));

        js::write_string(
            &mut text,
            &fallback.map_or_else(String::new, |name| format!(" {name}")),
        );
        text.push(':');

        for choice in recipe.axes.get(axis).into_iter().flatten() {
            let Some(name) = class(axis, choice) else {
                continue;
            };

            write_choice_test(&mut text, value, choice);
            text.push('?');
            js::write_string(&mut text, &format!(" {name}"));
            text.push(':');
        }

        text.push_str("\"\")");
    }

    text.push('}');
    module.overwrite(previous, application.spread.end, text)
}

/// Locates emitted declarations, skipping selectors, conditions, and quoted CSS data. Offsets are
/// UTF-8 byte offsets into `body`.
fn declaration_starts(
    body: &str,
    conditions: bool,
    mut openers: Option<&mut FxHashMap<usize, usize>>,
    starts: &mut Vec<usize>,
) {
    let bytes = body.as_bytes();

    starts.clear();

    let mut start = 0;
    let mut depth: i32 = 0;
    let mut blocks = 0;
    let mut custom = false;
    let mut quote: Option<u8> = None;
    let mut index = 0;

    while index < bytes.len() {
        let character = bytes[index];

        if character == b'\\' {
            // Skip the escaped character, which may span several bytes.
            index += 1;
            index += body[index.min(body.len())..]
                .chars()
                .next()
                .map_or(1, char::len_utf8);
            continue;
        }

        if let Some(open) = quote {
            if character == open {
                quote = None;
            }

            index += 1;
            continue;
        }

        if character == b'"' || character == b'\'' {
            quote = Some(character);
            index += 1;
            continue;
        }

        if character == b'/' && bytes.get(index + 1) == Some(&b'*') {
            let Some(end) = body[index + 2..].find("*/") else {
                break;
            };

            index += 2 + end + 2;
            continue;
        }

        match character {
            b'(' | b'[' => depth += 1,
            b')' | b']' => depth -= 1,
            _ if depth != 0 => {}
            b':' if body[start..index]
                .trim_start_matches(js::is_whitespace)
                .starts_with("--") =>
            {
                custom = true;
            }
            b'{' => {
                if custom {
                    blocks += 1;
                } else {
                    if conditions && index > start {
                        starts.push(start);

                        if let Some(openers) = openers.as_deref_mut() {
                            openers.insert(start, index);
                        }
                    }

                    start = index + 1;
                }
            }
            b'}' => {
                if blocks > 0 {
                    blocks -= 1;
                } else {
                    start = index + 1;
                    custom = false;
                }
            }
            b';' if blocks == 0 => {
                while start < index && body[start..].chars().next().is_some_and(js::is_whitespace) {
                    start += body[start..].chars().next().map_or(1, char::len_utf8);
                }

                if !conditions {
                    starts.push(start);
                }

                start = index + 1;
                custom = false;
            }
            _ => {}
        }

        index += 1;
    }
}

/// Splits a class list at each space, as `split(' ')` does. Lists are short, so a byte scan beats
/// the `memchr` dispatch a `char` pattern performs for every name.
fn split_spaces(list: &str) -> impl Iterator<Item = &str> {
    let bytes = list.as_bytes();
    let mut start = Some(0);

    std::iter::from_fn(move || {
        let from = start?;
        let end = bytes
            .get(from..)?
            .iter()
            .position(|byte| *byte == b' ')
            .map(|offset| from + offset);

        start = end.map(|end| end + 1);
        list.get(from..end.unwrap_or(bytes.len()))
    })
}

/// The brace of a rule whose selector is one unescaped class and whose body opens no other
/// block, as [`declaration_starts`] would find it.
fn simple_block(rule: &str) -> Option<usize> {
    let bytes = rule.as_bytes();
    let brace = memchr::memchr(b'{', bytes)?;
    let selector = bytes.get(1..brace)?;

    (bytes.first() == Some(&b'.')
        && !selector.is_empty()
        && selector
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
        && memchr::memchr(b'{', bytes.get(brace + 1..)?).is_none())
    .then_some(brace)
}

/// Decodes `\hex ` escapes in a class selector, as `/\\([0-9a-f]+) ?/gi` replacements do.
fn unescape(selector: &str) -> Cow<'_, str> {
    if !selector.contains('\\') {
        return Cow::Borrowed(selector);
    }

    let mut output = String::with_capacity(selector.len());
    let mut rest = selector;

    while let Some(index) = rest.find('\\') {
        output.push_str(&rest[..index]);

        let after = &rest[index + 1..];
        let digits = after.bytes().take_while(u8::is_ascii_hexdigit).count();

        if digits == 0 {
            output.push('\\');
            rest = after;
            continue;
        }

        let code = u32::from_str_radix(&after[..digits], 16)
            .ok()
            .and_then(char::from_u32);

        output.push(code.unwrap_or('\u{fffd}'));
        rest = &after[digits..];
        rest = rest.strip_prefix(' ').unwrap_or(rest);
    }

    output.push_str(rest);
    Cow::Owned(output)
}

/// Lists declarations in emitted order, through conditions and segments.
fn declarations(style: &NamedStyle) -> Vec<&Declaration> {
    match &style.rules {
        Some(rules) => rules
            .iter()
            .flat_map(|rule| declarations(&rule.style))
            .collect(),
        None => style.declarations.iter().collect(),
    }
}

fn collect_conditions(style: &NamedStyle, conditions: &mut Vec<Arc<str>>) {
    for rule in style.rules.iter().flatten() {
        if let Some(condition) = &rule.condition {
            conditions.push(Arc::clone(condition));
        }

        collect_conditions(&rule.style, conditions);
    }
}

/// Whether text starts with a property's kebab-case name and a colon, as `name:` declares it.
fn declares(text: &str, property: &str) -> bool {
    let mut rest = text.as_bytes().iter();

    for byte in property.bytes() {
        if byte.is_ascii_uppercase() {
            if rest.next() != Some(&b'-') || rest.next() != Some(&byte.to_ascii_lowercase()) {
                return false;
            }
        } else if rest.next() != Some(&byte) {
            return false;
        }
    }

    rest.next() == Some(&b':')
}

/// The byte length of a property's kebab-case name and its colon.
fn declaration_length(property: &str) -> usize {
    property.len() + property.bytes().filter(u8::is_ascii_uppercase).count() + 1
}

/// An owning call's authored data, read once for all of its rules.
#[derive(Default)]
struct Authored<'s> {
    condition_nodes: Vec<Span>,
    conditions: Vec<Arc<str>>,
    declarations: Vec<&'s Declaration>,
    locations: Vec<u32>,
    /// Declarations an earlier rule of the owner already mapped.
    used: Vec<bool>,
}

/// One-based lines and UTF-16 columns of source offsets.
struct Lines<'s> {
    offsets: &'s Utf16Index,
    starts: Vec<u32>,
}

impl<'s> Lines<'s> {
    fn new(source: &str, offsets: &'s Utf16Index) -> Self {
        let mut starts = vec![0];

        starts.extend(
            memchr::memchr_iter(b'\n', source.as_bytes())
                .filter_map(|index| u32::try_from(index + 1).ok()),
        );

        Self { offsets, starts }
    }

    fn position(&self, offset: u32) -> Position {
        let line = self.starts.partition_point(|start| *start <= offset).max(1);
        let start = self.starts.get(line - 1).copied().unwrap_or_default();

        Position {
            column: self.offsets.utf16(offset) - self.offsets.utf16(start),
            line: u32::try_from(line).unwrap_or(u32::MAX),
        }
    }
}

/// The position just after `source`'s prefix up to `offset`, counted as the TypeScript compiler
/// splits the prefix into lines.
fn end_of(source: &str, offset: u32) -> Position {
    let prefix = source.get(..offset as usize).unwrap_or(source);
    let line = memchr::memchr_iter(b'\n', prefix.as_bytes()).count() + 1;
    let last = prefix.rsplit('\n').next().unwrap_or_default();

    Position {
        column: u32::try_from(js::utf16_len(last)).unwrap_or(u32::MAX),
        line: u32::try_from(line).unwrap_or(u32::MAX),
    }
}

fn utf16_column(text: &str, byte: usize) -> u32 {
    u32::try_from(js::utf16_len(text.get(..byte).unwrap_or(text))).unwrap_or(u32::MAX)
}

/// Compiles one module's web output.
///
/// `units` names shared atomic rules across a graph. Without it, the module gets its own scope.
///
/// # Errors
///
/// Returns plain errors for CSS-only modules without explicit ids, and `Css.CompileError` from
/// emission.
pub fn compile<'a>(
    options: &Options<'_, 'a>,
    extracted: &Extracted<'a>,
    parsed: &Parsed<'a>,
    units: Option<&mut Units<'_>>,
) -> Result<Output> {
    let portable = !options.compiler;
    let module_id = options.module_id;
    let source: &'a str = options.source;
    let typed = typed(module_id);
    let mut portable_names: FxHashMap<Arc<str>, Arc<str>> = FxHashMap::default();

    if portable {
        check_portable(extracted, &mut portable_names)?;
    }

    let mut module = Edits::new(source);
    let program = parsed.program;

    for call in &extracted.contribution_calls {
        module.overwrite(call.start, call.end, contribution_text(call, typed))?;
    }

    let calls_by_start: FxHashMap<u32, &Call<'a>> = extracted
        .calls
        .iter()
        .map(|call| (call.start, call))
        .collect();
    // Modules import few bindings, so a list beats hashing every identifier.
    let imports: SmallVec<[&str; 8]> = program
        .body
        .iter()
        .filter_map(|statement| match statement {
            Statement::ImportDeclaration(import) => import.specifiers.as_ref(),
            _ => None,
        })
        .flatten()
        .map(|specifier| specifier.local().name.as_str())
        .collect();
    let mut walker = Walker {
        applications: FxHashMap::default(),
        calls: &calls_by_start,
        definitions: FxHashMap::default(),
        identifiers: FxHashMap::default(),
        imports,
        unused_selections: FxHashSet::default(),
    };

    walker.scan(&parsed.semantic);

    let local_applications = applications::create(
        program,
        &parsed.semantic,
        &extracted.calls,
        applications::Options {
            acyclic: options.settled.is_some_and(|settled| settled.acyclic),
            ..applications::Options::default()
        },
    );
    let found: Vec<&Application> = local_applications
        .iter()
        .flat_map(applications::Applications::find)
        .collect();
    // Compositions supersede their inputs' classes, so those reads stay unfolded.
    let compositions_intervals = Intervals::new(
        extracted
            .calls
            .iter()
            .filter(|call| call.composition.is_some() || call.runtime_composition.is_some())
            .map(|call| (call.start, call.end))
            .collect(),
    );
    let composing_span = |start: u32, end: u32| compositions_intervals.contains(start, end);
    let composing = |application: &Application| composing_span(application.start, application.end);
    let html_starts: FxHashSet<u32> = extracted
        .calls
        .iter()
        .filter(|call| call.output == Some(ThemeOutput::Html))
        .flat_map(|call| {
            call.runtime_composition
                .iter()
                .flatten()
                .filter_map(|input| input.application_start)
        })
        .collect();
    // The first call of each definition decides its output, as a search in source order would.
    // Without HTML output every application reads `className`.
    let mut outputs: FxHashMap<&str, bool> = FxHashMap::default();

    if extracted
        .calls
        .iter()
        .any(|call| call.output == Some(ThemeOutput::Html))
    {
        for call in &extracted.calls {
            if !outputs.contains_key(&*call.name) {
                outputs.insert(&call.name, call.output == Some(ThemeOutput::Html));
            }
        }
    }

    // An override folds when its value can follow an initialization guard, and when no
    // rewritten name inside it would need a second copy.
    let foldable_override = |application: &Application| {
        application.class_override.is_none_or(|value| {
            !outputs.get(&*application.name).copied().unwrap_or_default()
                && (application.initialized
                    || (value.simple
                        && source
                            .get(value.start as usize..value.end as usize)
                            .unwrap_or_default()
                            .split('.')
                            .all(|name| !walker.identifiers.contains_key(name.trim()))))
        })
    };
    let folded: Vec<&Application> = found
        .iter()
        .copied()
        .filter(|application| {
            !composing(application)
                && !html_starts.contains(&application.start)
                && foldable_override(application)
        })
        .collect();
    let folded_starts: FxHashSet<u32> =
        folded.iter().map(|application| application.start).collect();
    let bound = local_applications
        .as_ref()
        .map(applications::Applications::bound)
        .unwrap_or_default();
    let mut plans: Vec<(&Call<'_>, Vec<(&Bound<'_>, BoundFields)>)> = Vec::new();
    let mut selections: Vec<(&Call<'_>, Vec<(&Bound<'_>, Choices)>)> = Vec::new();
    let mut class_selections: Vec<(&Call<'_>, Vec<(&Bound<'_>, ClassFields<'_>)>)> = Vec::new();
    // Dynamic and recipe definitions whose every read folds to props after initialization, so no
    // read needs their callable.
    let mut inlined: FxHashSet<Arc<str>> = FxHashSet::default();
    let shadowed = parsed
        .semantic
        .scoping()
        .symbol_names()
        .any(|name| name == "Object" || name == "String");

    // Compositions whose one recipe input folds, by start offset.
    let mut composed: FxHashMap<u32, Choices> = FxHashMap::default();

    if !bound.applications.is_empty() || !bound.arguments.is_empty() {
        let named: FxHashMap<&str, &NamedStyle> = extracted
            .styles
            .styles
            .iter()
            .map(|style| (&*style.name, &**style))
            .collect();

        for call in &extracted.calls {
            let (Some(slots), Some(applied)) = (&call.slots, bound.applications.get(&call.name))
            else {
                continue;
            };

            if outputs.get(&*call.name).copied().unwrap_or_default() {
                continue;
            }

            let Some(style) = named.get(&*call.name) else {
                continue;
            };
            let properties = dynamic::inline(style, slots, &call.keywords);
            let folds: Vec<(&Bound<'_>, BoundFields)> = applied
                .iter()
                .filter(|application| {
                    !composing_span(application.start, application.end)
                        && !html_starts.contains(&application.start)
                })
                .filter_map(|application| {
                    bound_fields(application, slots, &properties)
                        .map(|fields| (application, fields))
                })
                .collect();

            if folds.len() == applied.len()
                && folds.iter().all(|(application, _)| application.initialized)
                && !bound.arguments.contains_key(&call.name)
                && !bound.partial.contains(&call.name)
            {
                inlined.insert(Arc::clone(&call.name));
            }

            plans.push((call, folds));
        }

        // Folded selections call `String`, as the specialized selector does.
        for call in extracted.calls.iter().filter(|_| !shadowed) {
            let Some(recipe) = &call.recipe else {
                continue;
            };
            let applied = bound
                .applications
                .get(&call.name)
                .map(Vec::as_slice)
                .unwrap_or_default();
            let arguments = bound
                .arguments
                .get(&call.name)
                .map(Vec::as_slice)
                .unwrap_or_default();

            if outputs.get(&*call.name).copied().unwrap_or_default()
                || recipe
                    .conditions
                    .as_ref()
                    .is_some_and(|conditions| !conditions.is_empty())
                || recipe
                    .payloads
                    .as_ref()
                    .is_some_and(|payloads| !payloads.is_empty())
            {
                continue;
            }

            // A guard's bare call would skip evaluating the authored values before it throws, so
            // only applications after initialization fold, as for attribute selection.
            if recipe.prefix.is_some() {
                let folds: Vec<(&Bound<'_>, ClassFields<'_>)> = applied
                    .iter()
                    .filter(|application| {
                        application.initialized
                            && !composing_span(application.start, application.end)
                            && !html_starts.contains(&application.start)
                    })
                    .filter_map(|application| {
                        recipe_classes(application, recipe).map(|fields| (application, fields))
                    })
                    .collect();

                if folds.len() == applied.len()
                    && arguments.is_empty()
                    && !bound.partial.contains(&call.name)
                {
                    inlined.insert(Arc::clone(&call.name));
                }

                class_selections.push((call, folds));
                continue;
            }

            // Guarded applications keep the callable, so only those after initialization fold.
            let folds: Vec<(&Bound<'_>, Choices)> = applied
                .iter()
                .filter(|application| {
                    application.initialized
                        && !composing_span(application.start, application.end)
                        && !html_starts.contains(&application.start)
                })
                .filter_map(|application| {
                    recipe_choices(
                        application.values,
                        recipe,
                        &parsed.semantic,
                        Some(&walker.identifiers),
                    )
                    .map(|choices| (application, choices))
                })
                .collect();
            let mut complete = folds.len() == applied.len() && !bound.partial.contains(&call.name);

            for application in arguments {
                // An omitted attribute folds to `undefined`, which only an element ignores.
                let choices = calls_by_start
                    .get(&application.outer)
                    .filter(|outer| foldable_composition(outer, application, options))
                    .and_then(|outer| {
                        recipe_choices(application.values, recipe, &parsed.semantic, None).filter(
                            |choices| {
                                outer.spread.is_some()
                                    || !choices
                                        .iter()
                                        .any(|(_, choice)| matches!(choice, Choice::Nullable(..)))
                            },
                        )
                    });

                match choices {
                    Some(choices) => {
                        composed.insert(application.outer, choices);
                    }
                    None => complete = false,
                }
            }

            if complete {
                inlined.insert(Arc::clone(&call.name));
            }

            selections.push((call, folds));
        }
    }

    let local = if portable || options.development {
        None
    } else {
        local_applications
            .as_ref()
            .map(|applications| applications.definitions(&inlined))
    };
    // Styles applied only alone to DOM elements, or inside cx, never meet another style's
    // classes, so atomic ones share rules like independent styles.
    let mut combined: FxHashSet<&str> =
        FxHashSet::with_capacity_and_hasher(found.len(), FxBuildHasher);

    combined.extend(
        found
            .iter()
            .filter(|application| !application.terminal && !composing(application))
            .map(|application| &*application.name),
    );

    let standalone: FxHashSet<Arc<str>> = local
        .iter()
        .flat_map(|local| local.values.keys())
        .filter(|name| !combined.contains(&***name))
        .cloned()
        .collect();
    let schemes = options.schemes.unwrap_or(
        !extracted.theme_appearances.is_empty()
            || !extracted.theme_scripts.is_empty()
            || !extracted.theme_selections.is_empty(),
    );
    let mut styles: Vec<Arc<NamedStyle>> = if portable || options.development {
        extracted.styles.styles.clone()
    } else {
        let dead = local_applications
            .as_ref()
            .map(applications::Applications::dead)
            .unwrap_or_default();

        if dead.is_empty() && standalone.is_empty() {
            extracted.styles.styles.clone()
        } else {
            extracted
                .styles
                .styles
                .iter()
                .map(|style| {
                    if dead.contains(&style.name) {
                        return Arc::new(NamedStyle {
                            css_output: style.css_output,
                            declarations: Vec::new(),
                            name: Arc::clone(&style.name),
                            ..NamedStyle::default()
                        });
                    }

                    // Grouped output keeps one class per style.
                    let atomic = style
                        .css_output
                        .or(options.css_output)
                        .unwrap_or(CssOutput::Atomic)
                        == CssOutput::Atomic;

                    if standalone.contains(&style.name) && atomic {
                        Arc::new(NamedStyle {
                            composition: Some(Composition::Independent),
                            ..(**style).clone()
                        })
                    } else {
                        Arc::clone(style)
                    }
                })
                .collect()
        }
    };
    // Definition and contribution calls are replaced whole.
    let replaced = Intervals::new(
        extracted
            .calls
            .iter()
            .map(|call| (call.start, call.end))
            .chain(
                extracted
                    .contribution_calls
                    .iter()
                    .map(|call| (call.start, call.end)),
            )
            .collect(),
    );
    let excluded = |span: Span| replaced.contains(span.start + 1, span.end);
    // Development keeps every component, so tools and updates still see each one.
    let chains = if portable || options.development {
        Vec::new()
    } else {
        fold_chains(
            &mut styles,
            &FoldChains {
                css_output: options.css_output,
                excluded: &excluded,
                folded: &folded,
                imports: options.wrappers,
                outputs: &outputs,
                parsed,
                program,
                settled: options.settled.map(|settled| &settled.imports),
                source,
            },
        )
    };
    let labels = if chains.is_empty() {
        extracted.styles.labels.clone()
    } else {
        extracted.styles.labels.as_ref().map(|labels| {
            let mut labels = (**labels).clone();

            for (index, chain) in chains.iter().enumerate() {
                if let Some(last) = chain.levels.last().and_then(|level| labels.get(level)) {
                    let label = Label {
                        name: Arc::from(format!("{}-fold-{index}", last.name)),
                        namespace: last.namespace.clone(),
                    };

                    labels.insert(Arc::clone(&chain.name), label);
                }
            }

            Arc::new(labels)
        })
    };
    let vars: Vec<(Arc<str>, Scope)> = extracted
        .vars
        .iter()
        .map(|(name, theme)| (Arc::clone(name), Scope::Definition(theme.metadata.clone())))
        .collect();
    let names: css::Names = portable_names
        .iter()
        .map(|(name, class)| (Arc::clone(name), Arc::clone(class)))
        .collect();
    if options.invalid_css_output {
        return Err(css::invalid_output(vec![Arc::from("cssOutput")]));
    }

    let css_options = css::Options {
        composition: options.composition,
        contributions: &extracted.contributions,
        contributions_only: false,
        css_output: options.css_output,
        deferred_scopes: options.deferred_scopes,
        development: options.development,
        labels: labels.as_deref(),
        names: portable.then_some(&names),
        schemes,
        scope: None,
        shared: options.shared,
        styles: &styles,
        vars: (!vars.is_empty()).then_some(vars.as_slice()),
    };
    let mut emitted = if let Some(units) = units {
        css::compile(&css_options, Some(units))?
    } else {
        let mut registry = Registry::new();
        let qualifier = identity::compact(module_id);
        let qualifier = &qualifier[qualifier.len().saturating_sub(6)..];
        let mut units = registry.scope(module_id, qualifier, Visibility::All);

        css::compile(&css_options, Some(&mut units))?
    };
    // A level's identity classes stay on the element, so only its generated classes combine.
    let generated: FxHashMap<&str, String> = chains
        .iter()
        .flat_map(|chain| &chain.levels)
        .filter_map(|level| {
            emitted
                .classes
                .get(level)
                .map(|classes| (&**level, classes.clone()))
        })
        .collect();
    let classes = classes(
        extracted,
        &mut emitted,
        portable,
        &portable_names,
        options.referenced,
    );
    let combined = combinations(&chains, &classes, &generated);
    let generator = Generator {
        chains: &chains,
        classes,
        composed: &composed,
        shadowed,
        owners: options.owners,
        settled: options.settled,
        style_classes: options.style_classes,
        emitted: &emitted,
        extracted,
        identifiers: &walker.identifiers,
        parsed,
        typed,
    };
    let mut state =
        generator.rewrite(&mut module, &walker, local.as_ref(), &found, &folded_starts)?;
    // Imported applications fold like local ones once the graph knows their class lists. A settled
    // import reads nothing, and a guard keeps failures before initialization otherwise.
    let imported: Vec<(&ImportedApplication, &str, bool)> = if portable || options.development {
        Vec::new()
    } else {
        extracted
            .imported_applications
            .iter()
            .filter(|application| !replaced.contains(application.start, application.end))
            .filter_map(|application| {
                let class = generator.input_class(&application.name)?;

                Some((application, class, generator.settled(&application.import)))
            })
            .collect()
    };
    let runtime = state.runtime.clone();
    let taken = |name: &str| walker.identifiers.contains_key(name);
    // Folded selection use sites and recipe applications share one set of selectors and tables.
    let mut helpers = selections::Helpers::new(&runtime, &taken, typed);
    // Development keeps every component, so tools and updates still see each one.
    let wrappers = if portable || options.development {
        wrappers::Wrappers::default()
    } else {
        let constants = state
            .constants
            .iter()
            .map(|(start, (end, classes))| (*start, *end, classes.as_str()));
        let settled = imported
            .iter()
            .filter(|(_, _, settled)| *settled)
            .map(|(application, class, _)| (application.start, application.end, *class));
        // Compositions and settled imported applications render one constant class list, which
        // a wrapper's element can carry as its only attribute.
        let applications: FxHashMap<u32, wrappers::Applied<'_>> = folded
            .iter()
            .filter(|application| !outputs.get(&*application.name).copied().unwrap_or_default())
            .filter_map(|application| {
                let classes = generator.classes.get(&application.name)?;

                Some((
                    application.start,
                    wrappers::Applied {
                        classes: classes.as_str(),
                        end: application.end,
                        guard: (!application.initialized).then(|| {
                            source
                                .get(application.start as usize..application.callee_end as usize)
                                .unwrap_or_default()
                        }),
                        local: true,
                    },
                ))
            })
            .chain(constants.chain(settled).map(|(start, end, classes)| {
                (
                    start,
                    wrappers::Applied {
                        classes,
                        end,
                        guard: None,
                        local: false,
                    },
                )
            }))
            .collect();
        // A selection's use site keeps reading the guard of an application that can run before
        // its definition initializes, so it throws where the component would.
        let recipes: FxHashMap<u32, selections::Recipe<'_>> = extracted
            .calls
            .iter()
            .filter(|call| !outputs.get(&*call.name).copied().unwrap_or_default())
            .filter_map(|call| {
                let recipe = call.recipe.as_ref().filter(|recipe| {
                    recipe.conditions.as_ref().is_none_or(Vec::is_empty)
                        && recipe.payloads.as_ref().is_none_or(Vec::is_empty)
                })?;
                let classes = generator.classes.get(&call.name)?;

                Some(
                    bound
                        .applications
                        .get(&call.name)?
                        .iter()
                        .filter(|application| {
                            !composing_span(application.start, application.end)
                                && !html_starts.contains(&application.start)
                        })
                        .map(move |application| {
                            (
                                application.start,
                                selections::Recipe {
                                    classes: classes.as_str(),
                                    definition: recipe,
                                    end: application.end,
                                    guard: (!application.initialized).then(|| {
                                        source
                                            .get(
                                                application.start as usize
                                                    ..application.callee_end as usize,
                                            )
                                            .unwrap_or_default()
                                    }),
                                },
                            )
                        }),
                )
            })
            .flatten()
            .collect();
        // A dynamic component's use site reads the fields its application folds to.
        let dynamics: FxHashMap<u32, dynamics::Application<'_>> = plans
            .iter()
            .filter_map(|(call, folds)| Some((generator.classes.get(&call.name)?, folds)))
            .flat_map(|(classes, folds)| {
                folds.iter().map(move |(application, fields)| {
                    (
                        application.start,
                        dynamics::Application {
                            classes: classes.as_str(),
                            end: application.end,
                            fields: fields.as_slice(),
                            guard: (!application.initialized).then(|| {
                                source
                                    .get(
                                        application.start as usize..application.callee_end as usize,
                                    )
                                    .unwrap_or_default()
                            }),
                        },
                    )
                })
            })
            .collect();

        wrappers::find(
            program,
            &parsed.semantic,
            &wrappers::Options {
                applications: &applications,
                combined: Some(&combined),
                dynamics: &dynamics,
                excluded: &excluded,
                imports: options.wrappers,
                recipes: &recipes,
                runtime: &state.runtime,
                settled: options.settled.map(|settled| &settled.imports),
                source,
                strings: !shadowed,
                taken: &taken,
            },
            &mut helpers,
        )
    };

    for application in &folded {
        let class_name = match (
            wrappers.prefixes.get(&application.start),
            generator.classes.get(&application.name),
        ) {
            (Some(prefix), Some(own)) => {
                let classes = quote(&format!("{} {own}", prefix.classes));

                if prefix.anchors.is_empty() {
                    classes
                } else {
                    let mut text = String::from("(");

                    wrappers::write_anchors(&mut text, &prefix.anchors);
                    text.push_str(&classes);
                    text.push(')');
                    text
                }
            }
            _ => json_class(&generator.classes, &application.name),
        };
        let html = outputs.get(&*application.name).copied().unwrap_or_default();
        let key = if html { "class" } else { "className" };
        let callee = source
            .get(application.start as usize..application.callee_end as usize)
            .unwrap_or_default();
        // A read of the folded object's own key, or a JSX spread of the object, needs only the
        // class list.
        let read = application
            .class_read
            .filter(|read| read.html == html)
            .map(|read| read.end);
        let spread = application.spread;

        match (application.class_override, application.initialized) {
            (None, true) => {
                if let Some(end) = read {
                    module.overwrite(application.start, end, class_name)?;
                } else if let Some(spread) = spread {
                    module.overwrite(
                        spread.start,
                        spread.end,
                        format!("{key}={{{class_name}}}"),
                    )?;
                } else {
                    module.overwrite(
                        application.start,
                        application.end,
                        format!("({{{key}:{class_name}}})"),
                    )?;
                }
            }
            // Keep a callable guard so bundlers also keep failures before initialization.
            (None, false) => {
                let guarded = format!("({callee}?{class_name}:{callee}().{key})");

                if let Some(end) = read {
                    module.overwrite(application.start, end, guarded)?;
                } else if let Some(spread) = spread {
                    module.overwrite(spread.start, spread.end, format!("{key}={{{guarded}}}"))?;
                } else {
                    module.overwrite(
                        application.start,
                        application.end,
                        format!("({callee}?{{{key}:{class_name}}}:{callee}())"),
                    )?;
                }
            }
            // The value stays in place, so rewrites inside it still apply.
            (Some(value), true) => {
                let open = format!("{}.merge({class_name},", state.runtime);

                state.callable = true;

                if let Some(end) = read {
                    module.overwrite(application.start, value.start, open)?;
                    module.overwrite(value.end, end, ")")?;
                } else if let Some(spread) = spread {
                    module.overwrite(spread.start, value.start, format!("{key}={{{open}"))?;
                    module.overwrite(value.end, spread.end, ")}")?;
                } else {
                    module.overwrite(application.start, value.start, format!("({{{key}:{open}"))?;
                    module.overwrite(value.end, application.end, ")})")?;
                }
            }
            // A simple value reads the same in both branches of the guard.
            (Some(value), false) => {
                let text = source
                    .get(value.start as usize..value.end as usize)
                    .unwrap_or_default();
                let merged = format!("{}.merge({class_name},{text})", state.runtime);
                let fallback = format!("{callee}({{className:{text}}})");

                state.callable = true;

                if let Some(end) = read {
                    module.overwrite(
                        application.start,
                        end,
                        format!("({callee}?{merged}:{fallback}.{key})"),
                    )?;
                } else if let Some(spread) = spread {
                    module.overwrite(
                        spread.start,
                        spread.end,
                        format!("{key}={{{callee}?{merged}:{fallback}.{key}}}"),
                    )?;
                } else {
                    module.overwrite(
                        application.start,
                        application.end,
                        format!("({callee}?{{{key}:{merged}}}:{fallback})"),
                    )?;
                }
            }
        }
    }

    for (application, class, settled) in imported {
        let class = quote(class);
        let value = if settled {
            state
                .consumed
                .push((application.start, application.callee_end));
            class
        } else {
            let callee = source
                .get(application.start as usize..application.callee_end as usize)
                .unwrap_or_default();

            format!("({callee}?{class}:{callee}().className)")
        };

        module.overwrite(
            application.spread.start,
            application.spread.end,
            format!("className={{{value}}}"),
        )?;
    }

    for (start, end, text) in wrappers.edits {
        module.overwrite(start, end, text)?;
    }

    state.consumed.extend(wrappers.renamed);

    state.callable |= wrappers.merges;

    for (call, folds) in &plans {
        let class_name = json_class(&generator.classes, &call.name);

        for (application, fields) in folds {
            fold_bound(&mut module, source, application, fields, &class_name)?;
        }
    }

    let value = unique(&walker.identifiers, "__zyzzValue");
    let mut folded = false;

    for (call, folds) in &class_selections {
        let class_name = generator.classes.get(&call.name).map_or("", String::as_str);
        let Some(recipe) = &call.recipe else {
            continue;
        };

        for (application, fields) in folds {
            if !select_classes(
                &mut module,
                application,
                fields,
                recipe,
                class_name,
                &mut helpers,
            )? {
                fold_classes(&mut module, application, fields, recipe, class_name, &value)?;
                folded = true;
            }
        }
    }

    state.callable |= helpers.merges;
    state.compositions.extend(helpers.statements);

    // Folded selections assign one module-scope value, read before the next assignment.
    if folded {
        state.compositions.push(if typed {
            format!("let {value}:unknown;")
        } else {
            format!("let {value};")
        });
    }

    for (call, folds) in &selections {
        let class_name = json_class(&generator.classes, &call.name);

        for (application, choices) in folds {
            let props = recipe_props(&class_name, choices, |span| {
                source
                    .get(span.start as usize..span.end as usize)
                    .unwrap_or_default()
                    .to_owned()
            });

            module.overwrite(application.start, application.end, props)?;
        }
    }

    generator.themes(&mut module, &walker, &mut state)?;
    generator.aliases(&mut module)?;
    generator.imports(&mut module, &walker, program)?;
    generator.retain(&mut module, program, &state.consumed, &wrappers.anchored)?;
    generator.runtime_import(&mut module, program, &state)?;

    let lines = Lines::new(source, &parsed.offsets);
    let css_map = if options.sorted || options.unmapped {
        None
    } else {
        Some(generator.css_map(
            options.source,
            &walker.definitions,
            &lines,
            module_id,
            (!vars.is_empty()).then_some(vars.as_slice()),
        )?)
    };
    // The module map writes its content from the source, so the map holds no copy.
    let map_options = MapOptions {
        hires: true,
        include_content: false,
        source: Some(module_id),
    };
    let (code, map) = if options.unmapped {
        let code = if portable {
            source.to_owned()
        } else {
            module.text()
        };

        (code, EncodedSourceMap::default().to_json())
    } else {
        let (code, map) = if portable {
            (
                source.to_owned(),
                MagicString::new(source).generate_map(&map_options),
            )
        } else {
            module.finish(&map_options)
        };

        (
            code,
            write_module_map(&map, module_id, source, options.placeholder),
        )
    };
    let classes = generator.classes;
    let css::Output {
        css,
        references,
        rules,
        shared,
        units,
        vars,
        ..
    } = emitted;
    let (css, css_map) = rewrite_namespaces(css, &extracted.namespaces, css_map, options.sorted)?;

    Ok(Output {
        classes,
        code,
        css,
        css_map,
        map,
        references,
        rules,
        shared,
        units,
        vars,
        wrappers: (!wrappers.exports.is_empty()).then(|| Arc::new(wrappers.exports)),
    })
}

/// `{ file, mappings, names, sources, sourcesContent, version }`, the module map's key order.
/// Content equal to `placeholder` is written as `0`.
fn write_module_map(
    map: &crate::mapping::magic_string::SourceMap,
    module_id: &str,
    source: &str,
    placeholder: Option<&str>,
) -> String {
    let content = if placeholder == Some(source) {
        0
    } else {
        source.len()
    };
    let mut output =
        String::with_capacity(map.mappings.len() + module_id.len() * 2 + content + 128);

    output.push_str("{\"file\":");
    js::write_string(&mut output, module_id);
    output.push_str(",\"mappings\":");
    js::write_mappings(&mut output, &map.mappings);
    output.push_str(",\"names\":[");

    for (index, name) in map.names.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }

        js::write_string(&mut output, name);
    }

    output.push_str("],\"sources\":[");

    for (index, source) in map.sources.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }

        js::write_string(&mut output, source);
    }

    output.push_str("],\"sourcesContent\":");
    // The map's one source is the module, whose content is written from the borrowed text.
    crate::mapping::gen_mapping::write_contents(
        &mut output,
        [Some(source)].into_iter(),
        placeholder,
    );
    output.push_str(",\"version\":3}");
    output
}

/// Rewrites namespace-sensitive selectors with declarations, composing the CSS map. Modules
/// without namespaces keep their CSS and map. With `lines`, each rule keeps its line and no map.
fn rewrite_namespaces(
    css: String,
    namespaces: &[crate::web::internal::namespace::Definition],
    map: Option<EncodedSourceMap>,
    lines: bool,
) -> Result<(String, EncodedSourceMap)> {
    if namespaces.is_empty() || css.is_empty() {
        return Ok((css, map.unwrap_or_default()));
    }

    if lines {
        let css = crate::compiler::internal::namespaces::rewrite_lines(&css, namespaces)?;

        return Ok((css, EncodedSourceMap::default()));
    }

    let (css, rewritten) =
        crate::compiler::internal::namespaces::rewrite(&css, namespaces, map.as_ref(), true)?;

    Ok((css, rewritten.or(map).unwrap_or_default()))
}

fn check_portable(
    extracted: &Extracted<'_>,
    portable_names: &mut FxHashMap<Arc<str>, Arc<str>>,
) -> Result<()> {
    for call in &extracted.calls {
        let Some(portable) = &call.portable else {
            return Err(message(
                "CSS-only output requires an explicit id for dynamic styles, variants, and compositions.",
            ));
        };

        portable_names.insert(Arc::clone(&call.name), Arc::clone(portable));
    }

    for (name, theme) in extracted.vars.iter() {
        let themed = !theme.metadata.values.is_empty()
            || extracted.theme_calls.iter().any(|call| {
                (call.name == *name
                    || call
                        .members
                        .iter()
                        .flat_map(js::Record::values)
                        .any(|member| member == name))
                    && call
                        .options
                        .as_ref()
                        .is_none_or(|options| options.has("themes") || options.has("theme"))
            });
        let explicit = theme
            .metadata
            .contract
            .identity
            .as_deref()
            .is_some_and(|identity| identity.starts_with("id-"));

        if themed && !explicit {
            return Err(message(
                "CSS-only themes require an explicit id on Config.create or Vars.define.",
            ));
        }
    }

    for call in &extracted.contribution_calls {
        if let Some(name) = &call.name
            && !explicit_contribution(name)
        {
            return Err(message(
                "CSS-only named stylesheet declarations require an explicit id.",
            ));
        }
    }

    if extracted.variable_calls.iter().any(|call| !call.explicit) {
        return Err(message("CSS-only output requires an explicit variable id."));
    }

    for style in &extracted.styles.styles {
        portable_selectors(style)?;
    }

    Ok(())
}

fn portable_selectors(style: &NamedStyle) -> Result<()> {
    for rule in style.rules.iter().flatten() {
        if let Some(condition) = &rule.condition
            && !condition.starts_with('@')
            && style_reference_without_id(condition)
        {
            return Err(message(
                "CSS-only selector references require an explicit style id.",
            ));
        }

        portable_selectors(&rule.style)?;
    }

    Ok(())
}

/// Matches `^(?:--)?z-(?:k|counterstyle|positiontry|colorprofile|fontpalettevalues|custommedia|cssfunction)id-`.
fn explicit_contribution(name: &str) -> bool {
    let name = name.strip_prefix("--").unwrap_or(name);
    let Some(rest) = name.strip_prefix("z-") else {
        return false;
    };

    [
        "k",
        "counterstyle",
        "positiontry",
        "colorprofile",
        "fontpalettevalues",
        "custommedia",
        "cssfunction",
    ]
    .iter()
    .any(|kind| {
        rest.strip_prefix(kind)
            .is_some_and(|rest| rest.starts_with("id-"))
    })
}

/// Matches `/\.z-style-(?!id-)/`.
fn style_reference_without_id(condition: &str) -> bool {
    condition
        .match_indices(".z-style-")
        .any(|(index, matched)| !condition[index + matched.len()..].starts_with("id-"))
}

fn contribution_text(
    call: &crate::compiler::internal::contributions::Call<'_>,
    typed: bool,
) -> String {
    let name = call.name.as_deref().unwrap_or_default();

    match call.kind {
        Factory::CssFunction => {
            let parameters = call.function.as_ref().map_or_else(
                || "[]".to_owned(),
                |function| {
                    let mut output = String::from("[");

                    for (index, parameter) in function.parameters.iter().enumerate() {
                        if index > 0 {
                            output.push(',');
                        }

                        themes::write_parameter(&mut output, parameter);
                    }

                    output.push(']');
                    output
                },
            );
            let returns = quote(
                call.function
                    .as_ref()
                    .map_or("*", |function| &function.returns),
            );
            let parameter = if typed {
                ": readonly (string | number)[]"
            } else {
                ""
            };
            let cast = if typed {
                format!(" as import('zyzz/web').cssFunction.Reference<{parameters}, {returns}>")
            } else {
                String::new()
            };

            format!(
                "((...args{parameter}) => {} + args.map(value => typeof value === 'string' && value.includes(',') && !value.trimStart().startsWith('{{') ? '{{' + value + '}}' : value).join(',') + ')'){cast}",
                quote(&format!("{name}("))
            )
        }
        Factory::CustomMedia => format!(
            "{}{}",
            quote(&format!("@media ({name})")),
            if typed {
                " as unknown as import('zyzz/web').customMedia.Reference"
            } else {
                ""
            }
        ),
        _ if call.name.is_none() => "void 0".to_owned(),
        kind => {
            let cast = if matches!(kind, Factory::Keyframes) || !typed {
                String::new()
            } else {
                format!(" as import('zyzz/web').{}.Reference", kind.as_str())
            };

            format!("{}{cast}", quote(name))
        }
    }
}

/// The module's class lists. Lists that need no identities move out of `emitted`, which keeps
/// them otherwise.
fn classes(
    extracted: &Extracted<'_>,
    emitted: &mut css::Output,
    portable: bool,
    portable_names: &FxHashMap<Arc<str>, Arc<str>>,
    referenced: Option<&FxHashSet<Arc<str>>>,
) -> IndexMap<Arc<str>, String, FxBuildHasher> {
    let identities: FxHashMap<&str, &str> = extracted
        .calls
        .iter()
        .filter_map(|call| {
            call.identity
                .as_deref()
                .filter(|identity| !identity.is_empty())
                .map(|identity| (&*call.name, identity))
        })
        .collect();

    // Emitted lists already hold distinct names, so only identities can change them.
    if emitted.plain && identities.is_empty() {
        return std::mem::take(&mut emitted.classes);
    }

    emitted
        .classes
        .iter()
        .map(|(name, value)| {
            let extra = identities.get(&**name).filter(|_| {
                !portable
                    || portable_names
                        .get(name)
                        .is_some_and(|portable| portable.starts_with("z-compose-"))
            });
            let extra: Option<Cow<'_, str>> = extra.map(|identity| {
                if portable {
                    Cow::Owned(
                        identity
                            .split(' ')
                            .filter(|name| name.starts_with("z-style-id-"))
                            .collect::<Vec<_>>()
                            .join(" "),
                    )
                } else if let Some(referenced) = referenced {
                    // Only selectors match identity classes, and a complete graph holds them all.
                    Cow::Owned(
                        identity
                            .split(' ')
                            .filter(|name| {
                                name.starts_with("z-style-id-") || referenced.contains(*name)
                            })
                            .collect::<Vec<_>>()
                            .join(" "),
                    )
                } else {
                    Cow::Borrowed(*identity)
                }
            });
            let mut list: SmallVec<[&str; 16]> = SmallVec::new();

            for class in value.split(' ').filter(|class| !class.is_empty()) {
                if !list.contains(&class) {
                    list.push(class);
                }
            }

            if let Some(extra) = &extra
                && !extra.is_empty()
                && !list.contains(&&**extra)
            {
                list.push(extra);
            }

            let mut joined = String::with_capacity(
                value.len() + extra.as_ref().map_or(0, |extra| extra.len() + 1),
            );

            for (index, class) in list.iter().enumerate() {
                if index > 0 {
                    joined.push(' ');
                }

                joined.push_str(class);
            }

            (Arc::clone(name), joined)
        })
        .collect()
}

/// Marks a folded application's classes while chains are planned, before CSS names exist.
const PLACEHOLDER: char = '\u{1}';

/// One merged style for the local styles a folded wrapper chain applies to one element.
struct Chain {
    /// Applied local styles in chain order.
    levels: Vec<Arc<str>>,
    /// Planned fold classes of the use sites the chain reaches, with a placeholder per level.
    list: Arc<str>,
    /// Name of the merged style.
    name: Arc<str>,
}

/// Inputs of [`fold_chains`].
struct FoldChains<'f, 'a> {
    /// Default output mode of styles without their own.
    css_output: Option<CssOutput>,
    /// Whether another edit replaces a range whole.
    excluded: &'f dyn Fn(Span) -> bool,
    /// Applications that fold to their class list.
    folded: &'f [&'f Application],
    /// Exported folds of imported modules.
    imports: Option<&'f wrappers::Imports>,
    /// Whether each definition renders HTML attributes.
    outputs: &'f FxHashMap<&'f str, bool>,
    parsed: &'f Parsed<'a>,
    program: &'a Program<'a>,
    /// Imports whose modules finish evaluating before this one.
    settled: Option<&'f FxHashSet<Arc<str>>>,
    source: &'a str,
}

/// Plans the wrapper folds of a module before CSS names exist, and adds one merged style to
/// `styles` for each chain of two or more local styles that a use site applies alone. The use
/// site then renders that style's class in place of the chain's classes.
fn fold_chains(styles: &mut Vec<Arc<NamedStyle>>, options: &FoldChains<'_, '_>) -> Vec<Chain> {
    let by_name: FxHashMap<&str, &Arc<NamedStyle>> =
        styles.iter().map(|style| (&*style.name, style)).collect();
    let mut names: Vec<&str> = Vec::new();
    let mut indices: FxHashMap<&str, usize> = FxHashMap::default();
    // Styles without rules render no class, so no fold applies them.
    let tokens: Vec<(&Application, String)> = options
        .folded
        .iter()
        .filter(|application| {
            !options
                .outputs
                .get(&*application.name)
                .copied()
                .unwrap_or_default()
                && by_name.get(&*application.name).is_some_and(|style| {
                    !style.declarations.is_empty()
                        || style.rules.as_ref().is_some_and(|rules| !rules.is_empty())
                })
        })
        .map(|application| {
            let index = *indices.entry(&application.name).or_insert_with(|| {
                names.push(&application.name);
                names.len() - 1
            });

            (*application, format!("{PLACEHOLDER}{index}"))
        })
        .collect();

    if tokens.is_empty() {
        return Vec::new();
    }

    let applications: FxHashMap<u32, wrappers::Applied<'_>> = tokens
        .iter()
        .map(|(application, token)| {
            (
                application.start,
                wrappers::Applied {
                    classes: token.as_str(),
                    end: application.end,
                    guard: (!application.initialized).then(|| {
                        options
                            .source
                            .get(application.start as usize..application.callee_end as usize)
                            .unwrap_or_default()
                    }),
                    local: true,
                },
            )
        })
        .collect();
    let planned = wrappers::find(
        options.program,
        &options.parsed.semantic,
        &wrappers::Options {
            applications: &applications,
            combined: None,
            dynamics: &FxHashMap::default(),
            excluded: options.excluded,
            imports: options.imports,
            // Selection folds keep their own classes, so planning leaves them out.
            recipes: &FxHashMap::default(),
            runtime: "",
            settled: options.settled,
            source: options.source,
            strings: false,
            taken: &|_| false,
        },
        &mut selections::Helpers::new("", &|_| false, false),
    );
    let mut chains: Vec<Chain> = Vec::new();
    let mut merged: Vec<Arc<NamedStyle>> = Vec::new();
    let mut seen: FxHashSet<&str> = FxHashSet::default();

    for list in &planned.lists {
        if !seen.insert(list) {
            continue;
        }

        let levels: Vec<&str> = list
            .split(' ')
            .filter_map(|token| token.strip_prefix(PLACEHOLDER))
            .filter_map(|index| index.parse::<usize>().ok())
            .filter_map(|index| names.get(index).copied())
            .collect();

        if levels.len() < 2 {
            continue;
        }

        let rules: Vec<Rule> = levels
            .iter()
            .filter_map(|level| by_name.get(level))
            .map(|style| Rule {
                condition: None,
                style: Arc::clone(style),
            })
            .collect();
        let mut name = format!("fold-{}", chains.len());

        while by_name.contains_key(name.as_str()) {
            name.push('_');
        }

        let name: Arc<str> = Arc::from(name);

        // The merged rule follows every authored rule, so only rules that style the folded
        // element itself keep their cascade.
        if !combination::targets_self(&rules) {
            continue;
        }

        let Some(combined) = combination::merge(&name, &rules, options.css_output) else {
            continue;
        };
        let independent = rules
            .iter()
            .all(|rule| rule.style.composition == Some(Composition::Independent));

        merged.push(Arc::new(NamedStyle {
            composition: independent.then_some(Composition::Independent),
            css_output: Some(CssOutput::Grouped),
            name: Arc::clone(&name),
            rules: Some(combined),
            ..NamedStyle::default()
        }));
        chains.push(Chain {
            levels: levels.into_iter().map(Arc::from).collect(),
            list: Arc::clone(list),
            name,
        });
    }

    styles.extend(merged);
    chains
}

/// The class lists that replace each chain's fold classes, by those classes. A chain's merged
/// class takes the place of its levels' generated classes, and their identity classes remain.
fn combinations(
    chains: &[Chain],
    classes: &IndexMap<Arc<str>, String, FxBuildHasher>,
    generated: &FxHashMap<&str, String>,
) -> FxHashMap<String, String> {
    let mut result: FxHashMap<String, String> = FxHashMap::default();

    'chains: for chain in chains {
        let Some(own) = classes.get(&chain.name).filter(|own| !own.is_empty()) else {
            continue;
        };
        let mut levels = chain.levels.iter();
        let mut from = String::with_capacity(chain.list.len() * 2);
        let mut to: Vec<&str> = Vec::new();

        for token in chain.list.split(' ') {
            if !from.is_empty() {
                from.push(' ');
            }

            if !token.starts_with(PLACEHOLDER) {
                from.push_str(token);
                to.push(token);
                continue;
            }

            let Some(list) = levels.next().and_then(|level| {
                classes
                    .get(level)
                    .map(|list| (list, generated.get(&**level)))
            }) else {
                continue 'chains;
            };
            let (list, generated) = list;

            from.push_str(list);

            if !to.contains(&own.as_str()) {
                to.push(own);
            }

            to.extend(list.split(' ').filter(|class| {
                generated.is_none_or(|generated| !generated.split(' ').any(|name| name == *class))
            }));
        }

        let mut joined = String::with_capacity(from.len());

        for (index, class) in to.iter().enumerate() {
            if to
                .get(..index)
                .is_some_and(|earlier| earlier.contains(class))
            {
                continue;
            }

            if !joined.is_empty() {
                joined.push(' ');
            }

            joined.push_str(class);
        }

        result.insert(from, joined);
    }

    result
}

/// Marks the HTML styles that linked HTML compositions read, so they bind composition helpers.
fn prepare(link: &themes::Link, calls: &[Call<'_>], prepared: &mut FxHashSet<Arc<str>>) {
    if link
        .style
        .as_ref()
        .is_some_and(|style| style.output == Some(ThemeOutput::Html))
        && let Some(call) = calls
            .iter()
            .find(|call| call.identity.as_deref() == Some(&*link.binding))
    {
        prepared.insert(Arc::clone(&call.name));
    }

    for member in link.members.iter().flat_map(js::Record::values) {
        prepare(member, calls, prepared);
    }
}

/// Which runtime helpers the rewritten module imports.
#[derive(Default)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "Each flag selects one independent runtime import."
)]
struct State {
    appearance: String,
    callable: bool,
    composition: String,
    /// Callee ranges of imported applications that no longer read their import.
    consumed: Vec<(u32, u32)>,
    composition_arguments: FxHashMap<(u32, u32), String>,
    composition_html: String,
    compositions: Vec<String>,
    conditional_recipe: String,
    /// Compositions spread alone onto DOM elements that render one constant class list, by
    /// call start, with the call end and the class list.
    constants: FxHashMap<u32, (u32, String)>,
    html: String,
    payload_recipe: String,
    recipe: String,
    runtime: String,
    selection: String,
    uses_appearance: bool,
    uses_composition: bool,
    uses_composition_html: bool,
    uses_conditional_recipe: bool,
    uses_html: bool,
    uses_payload_recipe: bool,
    uses_recipe: bool,
    uses_selection: bool,
    variables: String,
}

/// Whether a known application always follows its definition's initialization, given what the
/// graph proves about the module.
fn initialized(settled: Option<&Settled>, known: &KnownInput) -> bool {
    known.initialized
        || settled.is_some_and(|settled| {
            (known.acyclic && settled.acyclic)
                || known
                    .import
                    .as_ref()
                    .is_some_and(|import| settled.imports.contains(import))
        })
}

/// Whether a composition's props are its class list and the attributes of one recipe input: every
/// other input is present and brings nothing but classes that follow initialization.
fn foldable_composition(
    call: &Call<'_>,
    application: &Composed<'_>,
    options: &Options<'_, '_>,
) -> bool {
    application.initialized
        && call.output.is_none()
        && call.composition_cases.is_none()
        && call.runtime_composition.as_ref().is_some_and(|inputs| {
            inputs.iter().all(|input| {
                input.condition.is_none()
                    && match &input.known {
                        Some(known) => {
                            initialized(options.settled, known)
                                && (!known.imported
                                    || options
                                        .style_classes
                                        .is_some_and(|classes| classes.contains_key(&input.name)))
                        }
                        None => input.start == application.start,
                    }
            })
        })
}

struct Generator<'g, 'a> {
    /// Merged styles of folded wrapper chains.
    chains: &'g [Chain],
    classes: IndexMap<Arc<str>, String, FxBuildHasher>,
    /// Attributes of compositions that fold to props, by start offset.
    composed: &'g FxHashMap<u32, Choices>,
    /// Whether a module binding renames `Object` or `String`, which specialized selectors read.
    shadowed: bool,
    owners: Option<&'g Owners>,
    settled: Option<&'g Settled>,
    style_classes: Option<&'g FxHashMap<Arc<str>, Arc<str>>>,
    emitted: &'g css::Output,
    extracted: &'g Extracted<'a>,
    identifiers: &'g FxHashMap<&'a str, Vec<Span>>,
    parsed: &'g Parsed<'a>,
    typed: bool,
}

impl<'a> Generator<'_, 'a> {
    fn class(&self, name: &str) -> String {
        json_class(&self.classes, name)
    }

    /// The generated class list that applications of a composed definition carry.
    fn input_class(&self, name: &str) -> Option<&str> {
        self.classes.get(name).map(String::as_str).or_else(|| {
            self.style_classes
                .and_then(|classes| classes.get(name))
                .map(|class| &**class)
        })
    }

    /// Whether an import's module finishes evaluating before this one.
    fn settled(&self, import: &str) -> bool {
        self.settled
            .is_some_and(|settled| settled.imports.contains(import))
    }

    /// Whether no import cycle holds the module, so its functions run after its whole body.
    fn acyclic(&self) -> bool {
        self.settled.is_some_and(|settled| settled.acyclic)
    }

    /// Whether a known application always follows its definition's initialization, so its
    /// callee read can never throw.
    fn initialized(&self, known: &KnownInput) -> bool {
        initialized(self.settled, known)
    }

    /// The rewritten text of a source range.
    fn text(&self, module: &mut Edits<'a>, span: Span) -> String {
        module.slice(span.start, span.end).unwrap_or_else(|_| {
            self.parsed
                .source
                .get(span.start as usize..span.end as usize)
                .unwrap_or_default()
                .to_owned()
        })
    }

    /// Replaces a known application with its callee read, which still throws before
    /// initialization, followed by `value`. Conditions keep their authored evaluation.
    fn known_argument(
        &self,
        module: &mut Edits<'a>,
        known: &KnownInput,
        value: &str,
        mask: bool,
    ) -> String {
        let callee = &known.callee;
        let cast = if self.typed { " as unknown" } else { "" };
        let read = if self.initialized(known) {
            value.to_owned()
        } else {
            format!("(({callee}{cast})||{callee}(),{value})")
        };
        let Some(condition) = known.condition else {
            return read;
        };
        let left = self.text(module, condition);

        if mask {
            format!("(({left})?{read}:0)")
        } else {
            format!("({left})&&{read}")
        }
    }

    /// Selects one of the precompiled presence alternatives, indexed by the presence mask of the
    /// conditional arguments. A composition spread alone onto a DOM element becomes its
    /// `className` attribute, a class list chosen by a conditional or from a hoisted string
    /// table. Other compositions select from a hoisted table of frozen props.
    fn constant(
        &self,
        module: &mut Edits<'a>,
        state: &mut State,
        call: &Call<'a>,
        inputs: &[RuntimeInput],
        known: &[Option<&KnownInput>],
        factory: &str,
    ) -> Result<String> {
        let names: Vec<&str> = match &call.composition_cases {
            Some(cases) => cases.iter().map(|name| &**name).collect(),
            None => vec![&*call.name],
        };
        let classes: Vec<&str> = names
            .iter()
            .map(|name| self.classes.get(*name).map_or("", String::as_str))
            .collect();
        // An unconditional input that reads nothing adds no presence bit.
        let read: Vec<(&RuntimeInput, &KnownInput)> = inputs
            .iter()
            .zip(known)
            .filter_map(|(input, known)| Some((input, (*known)?)))
            .filter(|(input, known)| !self.initialized(known) || input.condition.is_some())
            .collect();

        if let Some(spread) = call.spread {
            module.overwrite(spread.start, call.start, "className={")?;

            if let ([(input, known)], [absent, present]) = (read.as_slice(), classes.as_slice())
                && input.condition.is_some()
                && self.initialized(known)
                && let Some(condition) = known.condition
            {
                return Ok(format!(
                    "({})?{}:{}",
                    self.text(module, condition),
                    quote(present),
                    quote(absent)
                ));
            }

            if read.is_empty() {
                let Some(class) = classes.first() else {
                    return Ok(String::new());
                };

                state
                    .constants
                    .insert(call.start, (call.end, (*class).to_owned()));
                return Ok(quote(class));
            }
        }

        let mut table = String::from("[");

        for (index, class) in classes.iter().enumerate() {
            if index > 0 {
                table.push(',');
            }

            if call.spread.is_some() {
                js::write_string(&mut table, class);
            } else {
                table.push_str("{className:");
                js::write_string(&mut table, class);
                table.push('}');
            }
        }

        table.push(']');
        state.compositions.push(if call.spread.is_some() {
            format!("const {factory}={table};")
        } else {
            format!("const {factory}=/*#__PURE__*/{table}.map(Object.freeze);")
        });

        let terms: Vec<String> = read
            .iter()
            .map(|(input, known)| {
                let value = input.condition.map_or_else(
                    || "0".to_owned(),
                    |condition| (1_u32 << condition).to_string(),
                );

                self.known_argument(module, known, &value, true)
            })
            .collect();

        if terms.is_empty() {
            return Ok(format!("{factory}[0]"));
        }

        Ok(format!("{factory}[{}]", terms.join("|")))
    }

    /// Binds a runtime composition helper to the precompiled presence alternatives and the
    /// ownership that inputs with overrides, recipes, or bindings replace.
    #[expect(
        clippy::too_many_arguments,
        reason = "The composition rewrite shares the module's edit state."
    )]
    fn runtime_composition(
        &self,
        module: &mut Edits<'a>,
        state: &mut State,
        call: &Call<'a>,
        inputs: &[RuntimeInput],
        known: &[Option<&KnownInput>],
        factory: &str,
        html: bool,
    ) -> String {
        let helper = if html {
            state.uses_composition_html = true;
            state.composition_html.clone()
        } else {
            state.uses_composition = true;
            state.composition.clone()
        };
        let mut config = String::from("{");

        match &call.composition_cases {
            Some(cases) => {
                config.push_str("\"cases\":[");

                for (index, name) in cases.iter().enumerate() {
                    if index > 0 {
                        config.push(',');
                    }

                    // An array prints a missing class list as `null`.
                    match self.classes.get(name) {
                        Some(class) => js::write_string(&mut config, class),
                        None => config.push_str("null"),
                    }
                }

                config.push_str("],");
            }
            // The last presence alternative is the complete class list, so only a call without
            // conditions carries it separately. `JSON.stringify` omits a missing class list.
            None => {
                if let Some(class) = self.classes.get(&call.name) {
                    config.push_str("\"className\":");
                    js::write_string(&mut config, class);
                    config.push(',');
                }
            }
        }

        config.push_str("\"inputs\":[");

        for (index, (input, known)) in inputs.iter().zip(known).enumerate() {
            if index > 0 {
                config.push(',');
            }

            let mut fields: Vec<String> = Vec::new();

            // Known inputs pass `true`, so the helper never reads their class list.
            if known.is_none() {
                let mut field = String::from("\"className\":");

                js::write_string(
                    &mut field,
                    self.input_class(&input.name).unwrap_or_default(),
                );
                fields.push(field);
            }

            if let Some(condition) = input.condition {
                fields.push(format!("\"condition\":{condition}"));
            }

            for (key, values) in [
                (
                    "attributes",
                    input
                        .owners
                        .iter()
                        .flat_map(|owner| owner.attributes.iter())
                        .collect::<Vec<_>>(),
                ),
                (
                    "prefixes",
                    input
                        .owners
                        .iter()
                        .flat_map(|owner| owner.prefixes.iter())
                        .collect::<Vec<_>>(),
                ),
                (
                    "slots",
                    input
                        .owners
                        .iter()
                        .flat_map(|owner| owner.slots.iter())
                        .collect::<Vec<_>>(),
                ),
            ] {
                if values.is_empty() {
                    continue;
                }

                let mut field = format!("\"{key}\":[");

                for (index, value) in values.iter().enumerate() {
                    if index > 0 {
                        field.push(',');
                    }

                    js::write_string(&mut field, value);
                }

                field.push(']');
                fields.push(field);
            }

            config.push('{');
            config.push_str(&fields.join(","));
            config.push('}');
        }

        config.push_str("]}");
        state.compositions.push(format!(
            "const {factory}=/*#__PURE__*/{helper}.create({config});"
        ));

        let arguments: Vec<String> = inputs
            .iter()
            .zip(known)
            .map(|(input, known)| match known {
                Some(known) => self.known_argument(module, known, "!0", false),
                None => state
                    .composition_arguments
                    .get(&(input.start, input.end))
                    .cloned()
                    .unwrap_or_default(),
            })
            .collect();

        format!("{factory}({})", arguments.join(","))
    }

    fn rewrite(
        &self,
        module: &mut Edits<'a>,
        walker: &Walker<'_, 'a>,
        local: Option<&applications::Definitions>,
        found: &[&Application],
        folded: &FxHashSet<u32>,
    ) -> Result<State> {
        let extracted = self.extracted;
        let identifiers = self.identifiers;
        let typed = self.typed;
        let mut state = State {
            appearance: unique(identifiers, "__zyzzAppearance"),
            composition: unique(identifiers, "__zyzzComposition"),
            composition_html: unique(identifiers, "__zyzzCompositionHtml"),
            conditional_recipe: unique(identifiers, "__zyzzConditionalRecipe"),
            html: unique(identifiers, "__zyzzHtml"),
            payload_recipe: unique(identifiers, "__zyzzPayloadRecipe"),
            recipe: unique(identifiers, "__zyzzRecipe"),
            runtime: unique(identifiers, "__zyzzProps"),
            selection: unique(identifiers, "__zyzzSelection"),
            variables: unique(identifiers, "__zyzzVariable"),
            ..State::default()
        };
        let mut prepared_html: FxHashSet<Arc<str>> = extracted
            .calls
            .iter()
            .filter(|call| call.output == Some(ThemeOutput::Html))
            .flat_map(|call| {
                call.runtime_composition
                    .iter()
                    .flatten()
                    .map(|input| Arc::clone(&input.name))
            })
            .collect();

        for link in extracted.theme_exports.iter().flat_map(js::Record::values) {
            prepare(link, &extracted.calls, &mut prepared_html);
        }

        for call in &extracted.variable_calls {
            let mut slot = String::new();

            match call.slots.get("value") {
                Some(binding) => packed_styles::encode_binding(&mut slot, binding),
                None => slot.push_str("undefined"),
            }

            module.overwrite(
                call.start,
                call.end,
                format!("{}.create({slot})", state.variables),
            )?;
        }

        let composed = Intervals::new(
            extracted
                .calls
                .iter()
                .filter(|call| call.composition.is_some())
                .map(|call| (call.start, call.end))
                .collect(),
        );
        // A composition that flattens a conditional one passes its applications to the helper.
        let flattened: FxHashSet<u32> = extracted
            .calls
            .iter()
            .flat_map(|call| call.runtime_composition.iter().flatten())
            .filter(|input| input.known.is_none())
            .filter_map(|input| input.application_start)
            .collect();
        // Arguments of rewritten compositions that follow initialization read nothing at runtime.
        // A contained composition is never rewritten, so its arguments keep their reads.
        let settled: FxHashSet<u32> = extracted
            .calls
            .iter()
            .filter(|call| !call.composition_case && !composed.contains(call.start, call.end))
            .flat_map(|call| {
                call.runtime_composition
                    .iter()
                    .flatten()
                    .filter(|input| {
                        input
                            .known
                            .as_ref()
                            .is_some_and(|known| self.initialized(known))
                    })
                    .filter_map(|input| input.application_start)
                    .chain(call.composition_settled.iter().copied())
                    .chain(
                        call.composition_hoisted
                            .iter()
                            .flatten()
                            .copied()
                            .filter(|_| self.acyclic()),
                    )
            })
            .filter(|start| !flattened.contains(start))
            .collect();
        // Definitions read only through folded applications need no class list of their own. True
        // marks definitions whose every read follows initialization.
        let read: FxHashSet<&str> = found
            .iter()
            .filter(|application| {
                !folded.contains(&application.start) && !settled.contains(&application.start)
            })
            .map(|application| &*application.name)
            .collect();
        let mut unread: FxHashMap<&str, bool> = FxHashMap::with_capacity_and_hasher(
            local.as_ref().map_or(0, |local| local.values.len()),
            FxBuildHasher,
        );

        unread.extend(
            local
                .iter()
                .flat_map(|local| local.values.iter())
                .filter(|(name, _)| !read.contains(&***name))
                .map(|(name, initialized)| (&**name, *initialized)),
        );

        let namespaces: Vec<&applications::Namespace> = local
            .iter()
            .flat_map(|local| local.namespaces.iter())
            .filter(|namespace| {
                namespace
                    .ends
                    .keys()
                    .all(|name| unread.get(&**name).copied().unwrap_or_default())
            })
            .collect();
        let mut erased: FxHashMap<&str, u32> = FxHashMap::with_capacity_and_hasher(
            namespaces
                .iter()
                .map(|namespace| namespace.ends.len())
                .sum(),
            FxBuildHasher,
        );

        erased.extend(
            namespaces
                .iter()
                .flat_map(|namespace| namespace.ends.iter().map(|(name, end)| (&**name, *end))),
        );

        // Members of a kept namespace that nothing reads become ambient, so the namespace object
        // carries no property for them.
        for (name, (start, end)) in local.iter().flat_map(|local| local.declarations.iter()) {
            if unread.get(&**name).copied().unwrap_or_default() {
                module.prepend_right(*start, "declare ")?;
                erased.insert(name, *end);
            }
        }

        // An ambient namespace keeps member types without runtime initialization. A namespace no
        // type names has nothing left to declare, so it is removed with its members.
        let removed: FxHashSet<&str> = namespaces
            .iter()
            .filter(|namespace| !namespace.typed)
            .flat_map(|namespace| namespace.ends.keys().map(|name| &**name))
            .collect();

        for namespace in &namespaces {
            if namespace.typed {
                module.prepend_right(namespace.start, "declare ")?;
            } else {
                module.remove(namespace.start, namespace.end)?;
            }
        }

        for call in &extracted.calls {
            if let Some(end) = erased.get(&*call.name)
                && !removed.contains(&*call.name)
            {
                let annotation = format!(
                    ": {}",
                    return_type(call, call.output == Some(ThemeOutput::Html))
                );

                module.overwrite(*end, call.start, annotation)?;
            }
        }

        let mut rewrites: Vec<&Call<'a>> = extracted.calls.iter().collect();

        // Rewrite contained expressions before the enclosing composition reads them. Contained
        // calls end before the calls that contain them.
        rewrites.sort_by_key(|call| call.end);

        for call in rewrites {
            if call.composition_case || composed.contains(call.start, call.end) {
                continue;
            }

            let Some(application) = walker.applications.get(&call.start).copied() else {
                continue;
            };
            let html = call.output == Some(ThemeOutput::Html);
            let key = if html { "class" } else { "className" };
            // Unread definitions hold no composition, recipe, or slots, and their replacement
            // reads no class list.
            let (class_name, props) = if unread.contains_key(&*call.name) {
                (String::new(), String::new())
            } else {
                let class_name = self.class(&call.name);
                let mut props = String::with_capacity(key.len() + class_name.len() + 3);

                props.push('{');
                props.push_str(key);
                props.push(':');
                props.push_str(&class_name);
                props.push('}');
                (class_name, props)
            };
            let compose_html = html && prepared_html.contains(&call.name);

            if compose_html {
                state.uses_composition_html = true;
            }

            let replacement = if let Some(initialized) = unread.get(&*call.name) {
                if erased.contains_key(&*call.name) {
                    String::new()
                } else {
                    // Guards read only truthiness, and failures before initialization still call it.
                    let value = if *initialized { "void 0" } else { "1" };

                    if typed {
                        format!("({value} as unknown as {})", return_type(call, html))
                    } else {
                        value.to_owned()
                    }
                }
            } else if let Some(inputs) = &call.runtime_composition {
                let base = format!("{}{}", state.composition, self.parsed.utf16(call.start));
                let mut factory = base.clone();

                while identifiers.contains_key(factory.as_str()) {
                    factory.push('_');
                }

                // Outer compositions that flatten this call read its authored arguments.
                for input in inputs {
                    state
                        .composition_arguments
                        .entry((input.start, input.end))
                        .or_insert_with(|| {
                            module.slice(input.start, input.end).unwrap_or_default()
                        });
                }

                let known: Vec<Option<&KnownInput>> = inputs
                    .iter()
                    .map(|input| {
                        input.known.as_ref().filter(|known| {
                            !known.imported || self.input_class(&input.name).is_some()
                        })
                    })
                    .collect();

                for (input, known) in inputs.iter().zip(&known) {
                    if let (Some(known), Some(start)) = (known, input.application_start)
                        && known.import.is_some()
                        && self.initialized(known)
                        && !flattened.contains(&start)
                    {
                        let end = start + u32::try_from(known.callee.len()).unwrap_or(u32::MAX);

                        state.consumed.push((start, end));
                    }
                }

                if let Some(choices) = self.composed.get(&call.start) {
                    recipe_props(&class_name, choices, |span| self.text(module, span))
                } else if !html && known.iter().all(Option::is_some) {
                    self.constant(module, &mut state, call, inputs, &known, &factory)?
                } else {
                    self.runtime_composition(
                        module, &mut state, call, inputs, &known, &factory, html,
                    )
                }
            } else if let Some(guards) = &call.composition {
                let guards: Vec<&Arc<str>> = guards
                    .iter()
                    .zip(&call.composition_hoisted)
                    .filter(|(_, hoisted)| hoisted.is_none() || !self.acyclic())
                    .map(|(guard, _)| guard)
                    .collect();

                if guards.is_empty()
                    && !html
                    && let Some(classes) = self.classes.get(&call.name)
                {
                    state
                        .constants
                        .insert(call.start, (call.end, classes.clone()));
                }

                let base = if compose_html {
                    format!(
                        "{}.from({{className:{class_name}}})",
                        state.composition_html
                    )
                } else {
                    format!("({props})")
                };
                let cast = if typed { " as unknown" } else { "" };

                guards.iter().rev().fold(base, |result, guard| {
                    format!("(({guard}{cast})?{result}:{guard}())")
                })
            } else if let Some(recipe) = &call.recipe {
                let conditional = recipe
                    .conditions
                    .as_ref()
                    .is_some_and(|conditions| !conditions.is_empty());
                let helper = if conditional {
                    state.conditional_recipe.clone()
                } else {
                    state.recipe.clone()
                };

                if conditional {
                    state.uses_conditional_recipe = true;
                }

                let payload = recipe
                    .payloads
                    .as_ref()
                    .is_some_and(|payloads| !payloads.is_empty());

                if payload {
                    state.uses_payload_recipe = true;
                }

                let specialized = !conditional && !payload && !html && !self.shadowed;
                let mut selection = String::new();

                if specialized && let Some(prefix) = &recipe.prefix {
                    write_class_selector(&mut selection, recipe, prefix, &class_name, typed);
                } else if specialized {
                    write_selector(&mut selection, recipe, &class_name, typed);
                } else {
                    if !conditional {
                        state.uses_recipe = true;
                    }

                    let _ = write!(selection, "/*#__PURE__*/{helper}.create({{\"axes\":");

                    write_axes(&mut selection, recipe);
                    selection.push_str(",\"defaults\":");
                    write_defaults(&mut selection, recipe);

                    if let Some(prefix) = &recipe.prefix {
                        selection.push_str(",\"prefix\":");
                        js::write_string(&mut selection, prefix);
                    }

                    if let Some(silent) = &recipe.silent {
                        selection.push_str(",\"silent\":");
                        js::write_object(
                            &mut selection,
                            silent.iter().map(|(axis, choices)| (&**axis, choices)),
                            |output, choices| write_strings(output, choices),
                        );
                    }

                    if let Some(conditions) = &recipe.conditions {
                        selection.push_str(",\"conditions\":");
                        write_strings(&mut selection, conditions);
                    }

                    if self.classes.contains_key(&call.name) {
                        selection.push_str(",\"className\":");
                        selection.push_str(&class_name);
                    }

                    if !payload && html && !compose_html {
                        selection.push_str(",\"html\":true");
                    }

                    selection.push_str("})");
                }

                let value = if payload {
                    let mut value = format!("{}.create({{...", state.payload_recipe);

                    write_recipe(&mut value, recipe, html && !compose_html);
                    let _ = write!(value, ",select:{selection}}})");
                    value
                } else {
                    selection
                };
                let bound = if compose_html {
                    format!("{}.bind({value})", state.composition_html)
                } else {
                    value
                };
                let kind = recipe_type(call, recipe, html);

                // A specialized selector returns plain records, which assert through unknown.
                let cast = if specialized { " as unknown" } else { "" };

                if typed {
                    format!("({bound}{cast} as {kind})")
                } else {
                    bound
                }
            } else if let Some(slots) = &call.slots {
                let output = if html { ",\"html\"" } else { "" };
                let kind = format!(
                    "import('zyzz').style.Dynamic<{}{output}>",
                    call.values_type.as_deref().unwrap_or_default()
                );
                let mut reads = String::new();

                for (index, key) in slots.keys().enumerate() {
                    let _ = write!(
                        reads,
                        "const v{index}=input[{}]{};",
                        quote(key),
                        if typed { " as string | number" } else { "" }
                    );
                }

                let assignments = slots
                    .values()
                    .enumerate()
                    .map(|(index, slot)| {
                        format!("{}:v{index}===''?' ':v{index}", quote(&slot.name))
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                let parameter = if typed {
                    format!(":Parameters<{kind}>[0]")
                } else {
                    String::new()
                };
                let value = format!(
                    "(input{parameter})=>{{{reads}const external=input.className;const style=input.style;return {{className:external?{class_name}+\" \"+external:{class_name},style:{{...input.vars,...style,{assignments}}}}}}}"
                );
                let result = if compose_html {
                    format!("{}.bind({value})", state.composition_html)
                } else if html {
                    format!("{}.bind({value})", state.html)
                } else {
                    format!("({value})")
                };

                if html && !compose_html {
                    state.uses_html = true;
                }

                if typed {
                    format!("({result} as {kind})")
                } else {
                    result
                }
            } else if application.folded {
                if compose_html {
                    format!(
                        "{}.from({{className:{class_name}}})",
                        state.composition_html
                    )
                } else {
                    format!("({props})")
                }
            } else if html {
                if compose_html {
                    state.callable = true;

                    let cast = if typed {
                        " as import('zyzz').style.ReturnType<'html'>"
                    } else {
                        ""
                    };

                    format!(
                        "({}.bind({}.create({{className:{class_name}}})){cast})",
                        state.composition_html, state.runtime
                    )
                } else {
                    state.uses_html = true;
                    format!(
                        "/*#__PURE__*/{}.create({{className:{class_name}}})",
                        state.html
                    )
                }
            } else {
                // Unused definitions then tree-shake, such as those read only in compositions.
                format!("/*#__PURE__*/{}.create({props})", state.runtime)
            };

            if !removed.contains(&*call.name) {
                module.overwrite(call.start, application.end, &replacement)?;
            }

            if call.recipe.is_none()
                && call.slots.is_none()
                && call.runtime_composition.is_none()
                && !application.folded
                && !unread.contains_key(&*call.name)
                && !html
            {
                state.callable = true;
            }
        }

        Ok(state)
    }

    /// Replaces theme and configuration calls with their compiled scope props.
    fn themes(
        &self,
        module: &mut Edits<'a>,
        walker: &Walker<'_, 'a>,
        state: &mut State,
    ) -> Result<()> {
        for call in &self.extracted.theme_calls {
            let props = self.theme_props(call, walker, state);
            let assertion = if self.typed {
                match &call.type_text {
                    Some(text) => format!(" as {text}"),
                    None => format!(" as import('zyzz').Vars.Definition<{}>", call.token_type),
                }
            } else {
                String::new()
            };

            module.overwrite(call.start, call.end, format!("({props}{assertion})"))?;
        }

        Ok(())
    }

    fn theme_props(
        &self,
        call: &themes::Call,
        walker: &Walker<'_, 'a>,
        state: &mut State,
    ) -> String {
        let extracted = self.extracted;
        let vars = &self.emitted.vars;

        if call.variable_set {
            return "{}".to_owned();
        }

        let Some(members) = &call.members else {
            return format!("{{className:{}}}", json_class(vars, &call.name));
        };
        let script = extracted.theme_scripts.contains(&call.name);
        let root = extracted.theme_appearances.contains(&call.name);

        if script || root {
            state.uses_appearance = true;
        }

        let option = |key: &str| {
            call.options
                .as_ref()
                .and_then(|options| options.get(key))
                .cloned()
                .unwrap_or(Data::Undefined)
        };
        // Helpers are emitted only when referenced. Both share the configured storage key.
        let storage = Some(option("storageKey")).filter(truthy);
        let appearance = state.appearance.clone();
        let selection = state.selection.clone();
        let helpers = |entries: &str, default_theme: Option<&str>| {
            let default_theme = default_theme.filter(|theme| !theme.is_empty());
            let mut output = String::new();

            if root {
                let _ = write!(output, "appearance:{appearance}.root({entries}");

                if storage.is_some() || default_theme.is_some() {
                    output.push_str(",{");

                    if let Some(theme) = default_theme {
                        output.push_str("\"defaultVars\":");
                        js::write_string(&mut output, theme);
                    }

                    if let Some(storage) = &storage {
                        if default_theme.is_some() {
                            output.push(',');
                        }

                        output.push_str("\"storageKey\":");
                        js::write_data(&mut output, storage);
                    }

                    output.push('}');
                }

                output.push_str("),");
            }

            if script {
                let _ = write!(output, "script:{appearance}.create({entries}");

                if let Some(storage) = &storage {
                    output.push_str(",{\"storageKey\":");
                    js::write_data(&mut output, storage);
                    output.push('}');
                }

                output.push_str("),");
            }

            output
        };
        let scope = |name: Option<&Arc<str>>| match name.and_then(|name| vars.get(name)) {
            Some(class) => format!("{{\"className\":{}}}", quote(class)),
            None => "{}".to_owned(),
        };
        let themes = truthy(&option("themes"));
        let html = option("output").as_str() == Some("html");

        if call.variable_config {
            let selected = extracted.theme_selections.contains(&call.name)
                || extracted
                    .theme_exports
                    .iter()
                    .flat_map(js::Record::values)
                    .any(|link| {
                        link.call.name == call.name
                            && link.kind == themes::LinkKind::Config
                            && !link.call.initialization
                            && !link.call.root
                    });
            let entries: Vec<(String, Option<&String>)> = if themes {
                members
                    .iter()
                    .filter_map(|(key, name)| {
                        let path = member_path(key)?;

                        (path.len() == 2 && path.first().is_some_and(|first| first == "themes"))
                            .then(|| (path.into_iter().nth(1).unwrap_or_default(), vars.get(name)))
                    })
                    .collect()
            } else {
                vec![("default".to_owned(), vars.get(&call.name))]
            };
            let fallback = match option("defaultTheme") {
                Data::Undefined | Data::Null => Data::string("default"),
                value => value,
            };
            let catalog = if themes {
                write_entries(&entries)
            } else {
                "[]".to_owned()
            };
            let default_theme = themes.then(|| fallback.to_js_string());
            let helpers = helpers(&catalog, default_theme.as_deref());

            if !selected {
                return format!("{{{}}}", helpers.strip_suffix(',').unwrap_or(&helpers));
            }

            state.uses_selection = true;

            let mut fallback_json = String::new();

            js::write_data(&mut fallback_json, &fallback);

            // Rollup drops required selectors when a pure call initializes a destructured object
            // property.
            return format!(
                "{{{helpers}vars:{selection}.create({},{html},'set',{fallback_json})}}",
                write_entries(&entries)
            );
        }

        if themes {
            let mut catalog: js::Record<Option<&String>> = js::Record::new();

            for (key, name) in members.iter() {
                if let Some(mut path) = member_path(key)
                    && path.len() == 2
                {
                    catalog.insert(path.swap_remove(1), vars.get(name));
                }
            }

            let entries: Vec<(String, Option<&String>)> = catalog
                .iter()
                .map(|(key, value)| (key.to_string(), *value))
                .collect();
            let entries = write_entries(&entries);
            let default_theme = option("defaultTheme");
            let helpers = helpers(&entries, default_theme.as_str());
            let theme = scope(members.get("[\"theme\"]"));

            if walker.unused_selections.contains(&call.start) {
                return format!("{{{helpers}theme:{theme}}}");
            }

            state.uses_selection = true;

            return format!(
                "{{{helpers}theme:{theme},themes:/*#__PURE__*/{selection}.create({entries},{html})}}"
            );
        }

        if members.contains_key("[\"theme\"]") {
            return format!(
                "{{{}theme:{}}}",
                helpers("[]", None),
                scope(members.get("[\"theme\"]"))
            );
        }

        if script || root {
            let helpers = helpers("[]", None);

            return format!("{{{}}}", &helpers[..helpers.len() - 1]);
        }

        "{}".to_owned()
    }

    /// Replaces bound authoring aliases with values that keep their inferred types.
    fn aliases(&self, module: &mut Edits<'a>) -> Result<()> {
        for alias in &self.extracted.theme_aliases {
            let call = &alias.call;
            let kind = match &call.type_text {
                Some(text) => text.to_string(),
                None => format!("import('zyzz').Vars.Definition<{}>", call.token_type),
            };

            if alias.retained {
                if self.typed {
                    let text = self
                        .parsed
                        .source
                        .get(call.start as usize..call.end as usize)
                        .unwrap_or_default();

                    module.overwrite(call.start, call.end, format!("({text} as {kind})"))?;
                }

                continue;
            }

            let member = if call.recipe { "variants" } else { "style" };
            let mut members: Vec<&str> = Vec::new();

            for binding in alias.bindings.iter().flatten() {
                let name = match binding {
                    themes::AliasBinding::Style => "style",
                    themes::AliasBinding::Variants => "variants",
                };

                if !members.contains(&name) {
                    members.push(name);
                }
            }

            if alias.bindings.is_none() {
                members.push(member);
            }

            let value = if alias.destructured {
                format!(
                    "{{{}}}",
                    members
                        .iter()
                        .map(|member| format!("{member}:undefined"))
                        .collect::<Vec<_>>()
                        .join(",")
                )
            } else {
                "undefined".to_owned()
            };
            let assertion = match (self.typed, alias.destructured) {
                (false, _) => String::new(),
                (true, true) => format!(
                    " as unknown as {{{}}}",
                    members
                        .iter()
                        .map(|member| format!("readonly {member}:{kind}['{member}']"))
                        .collect::<Vec<_>>()
                        .join(";")
                ),
                (true, false) => format!(" as unknown as {kind}['{member}']"),
            };

            module.overwrite(call.start, call.end, format!("({value}{assertion})"))?;
        }

        Ok(())
    }

    /// Inlines theme references outside rewritten calls and removes authoring imports that no
    /// remaining code reads.
    fn imports(
        &self,
        module: &mut Edits<'a>,
        walker: &Walker<'_, 'a>,
        program: &Program<'a>,
    ) -> Result<()> {
        let extracted = self.extracted;
        let mut replacements: Vec<(u32, u32)> = extracted
            .calls
            .iter()
            .map(|call| {
                (
                    call.start,
                    walker
                        .applications
                        .get(&call.start)
                        .map_or(call.end, |application| application.end),
                )
            })
            .chain(
                extracted
                    .contribution_calls
                    .iter()
                    .map(|call| (call.start, call.end)),
            )
            .chain(
                extracted
                    .variable_calls
                    .iter()
                    .map(|call| (call.start, call.end)),
            )
            .chain(
                extracted
                    .theme_aliases
                    .iter()
                    .map(|alias| (alias.call.start, alias.call.end)),
            )
            .chain(
                extracted
                    .theme_calls
                    .iter()
                    .map(|call| (call.start, call.end)),
            )
            .collect();

        replacements.sort_by_key(|(start, _)| *start);

        for reference in &extracted.static_theme_references {
            if !replaced(&replacements, reference.start, reference.end) {
                module.overwrite(reference.start, reference.end, quote(&reference.value))?;
            }
        }

        for reference in &extracted.theme_references {
            if !replaced(&replacements, reference.start, reference.end) {
                module.overwrite(
                    reference.start,
                    reference.end,
                    json_class(&self.emitted.vars, &reference.name),
                )?;
            }
        }

        replacements.extend(
            extracted
                .theme_references
                .iter()
                .map(|reference| (reference.start, reference.end)),
        );
        replacements.extend(
            extracted
                .static_theme_references
                .iter()
                .map(|reference| (reference.start, reference.end)),
        );
        replacements.sort_by_key(|(start, _)| *start);

        for statement in &program.body {
            let Statement::ImportDeclaration(node) = statement else {
                continue;
            };
            let names: &[&str] = match node.source.value.as_str() {
                "zyzz/base-ui/react" => &["defineConfig", "style"],
                "zyzz" => &[
                    "Config",
                    "cx",
                    "defineConfig",
                    "defineVars",
                    "extendVars",
                    "style",
                    "Vars",
                    "variable",
                    "variants",
                ],
                "zyzz/web" => &[
                    "Css",
                    "cssFunction",
                    "customMedia",
                    "importCss",
                    "namespace",
                    "colorProfile",
                    "counterStyle",
                    "fontPaletteValues",
                    "fontFeatureValues",
                    "page",
                    "property",
                    "viewTransition",
                    "global",
                    "fontFace",
                    "keyframes",
                    "layers",
                    "positionTry",
                ],
                _ => continue,
            };
            let Some(specifiers) = &node.specifiers else {
                continue;
            };
            let removed: Vec<bool> = specifiers
                .iter()
                .map(|specifier| {
                    let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier else {
                        return false;
                    };

                    if node.import_kind == ImportOrExportKind::Type
                        || specifier.import_kind == ImportOrExportKind::Type
                        || !names.contains(&specifier.imported.name().as_str())
                    {
                        return false;
                    }

                    // Conservative retention also protects type queries and shadowed references.
                    !walker
                        .identifiers
                        .get(specifier.local.name.as_str())
                        .is_some_and(|references| {
                            references.iter().any(|reference| {
                                (reference.start < node.span.start || reference.end > node.span.end)
                                    && !replaced(&replacements, reference.start, reference.end)
                            })
                        })
                })
                .collect();

            if !removed.contains(&true) {
                continue;
            }

            let retained: Vec<&ImportDeclarationSpecifier> = specifiers
                .iter()
                .zip(&removed)
                .filter(|(_, removed)| !**removed)
                .map(|(specifier, _)| specifier)
                .collect();

            if retained.is_empty() {
                module.remove(node.span.start, node.span.end)?;
            } else if retained.iter().all(|specifier| {
                !matches!(specifier, ImportDeclarationSpecifier::ImportSpecifier(_))
            }) {
                let text: Vec<&str> = retained
                    .iter()
                    .map(|specifier| specifier.span().source_text(self.parsed.source))
                    .collect();

                module.overwrite(
                    node.span.start,
                    node.source.span.start,
                    format!("import {} from ", text.join(", ")),
                )?;
            } else {
                // Preserve the import source, attributes, and untouched specifier spelling.
                for (index, specifier) in specifiers.iter().enumerate() {
                    if !removed.get(index).copied().unwrap_or_default() {
                        continue;
                    }

                    if let Some(next) = specifiers.get(index + 1) {
                        module.remove(specifier.span().start, next.span().start)?;
                    } else if let Some(previous) =
                        index.checked_sub(1).and_then(|index| specifiers.get(index))
                    {
                        module.remove(previous.span().end, specifier.span().end)?;
                    }
                }
            }
        }

        Ok(())
    }

    /// Keeps importing each module whose bindings folded applications stopped reading. TypeScript
    /// elides an import none of whose bindings are read, which would drop that module's
    /// stylesheet and evaluation, so an import whose every read folded loses its bindings, and
    /// one that keeps other reads gains a bare import beside it.
    fn retain(
        &self,
        module: &mut Edits<'a>,
        program: &Program<'a>,
        consumed: &[(u32, u32)],
        anchored: &FxHashSet<Arc<str>>,
    ) -> Result<()> {
        if consumed.is_empty() {
            return Ok(());
        }

        let consumed = Intervals::new(consumed.to_vec());
        let scoping = self.parsed.semantic.scoping();
        let nodes = self.parsed.semantic.nodes();

        for statement in &program.body {
            let Statement::ImportDeclaration(node) = statement else {
                continue;
            };
            let Some(specifiers) = node.specifiers.as_ref().filter(|list| !list.is_empty()) else {
                continue;
            };

            if node.import_kind == ImportOrExportKind::Type
                || node.source.value == "zyzz"
                || node.source.value.starts_with("zyzz/")
            {
                continue;
            }

            let mut folded = false;
            let mut read = false;

            for specifier in specifiers {
                let local = specifier.local();
                let symbol = local.symbol_id.get().filter(|_| {
                    !anchored.contains(local.name.as_str())
                        && !matches!(specifier, ImportDeclarationSpecifier::ImportSpecifier(specifier)
                            if specifier.import_kind == ImportOrExportKind::Type)
                });
                let Some(symbol) = symbol else {
                    read = true;
                    continue;
                };

                for reference in scoping.get_resolved_reference_ids(symbol) {
                    let span = nodes
                        .get_node(scoping.get_reference(*reference).node_id())
                        .kind()
                        .span();

                    if consumed.contains(span.start + 1, span.end) {
                        folded = true;
                    } else {
                        read = true;
                    }
                }
            }

            if !folded {
                continue;
            }

            // The bare import repeats the source with its attributes.
            let end = node
                .with_clause
                .as_ref()
                .map_or(node.source.span.end, |clause| clause.span.end);
            let specifier = self
                .parsed
                .source
                .get(node.source.span.start as usize..end as usize)
                .unwrap_or_default();

            if read {
                module.append_left(node.span.end, format!("\nimport {specifier};"))?;
            } else {
                module.overwrite(node.span.start, node.source.span.start, "import ")?;
            }
        }

        Ok(())
    }

    /// Imports the runtime helpers the rewritten module reads.
    fn runtime_import(
        &self,
        module: &mut Edits<'a>,
        program: &Program<'a>,
        state: &State,
    ) -> Result<()> {
        let variables = !self.extracted.variable_calls.is_empty();

        if !(state.callable
            || state.uses_recipe
            || state.uses_composition
            || state.uses_composition_html
            || state.uses_conditional_recipe
            || state.uses_payload_recipe
            || state.uses_html
            || state.uses_selection
            || state.uses_appearance
            || variables
            || !state.compositions.is_empty())
        {
            return Ok(());
        }

        let source = self.parsed.source;
        // Insertion after a hashbang keeps executable module syntax intact.
        let hashbang = if source.starts_with("#!") {
            source.find('\n').map_or(0, |index| index + 1)
        } else {
            0
        };
        let offset = program.directives.last().map_or_else(
            || u32::try_from(hashbang).unwrap_or(u32::MAX),
            |directive| directive.span.end,
        );

        if !state.compositions.is_empty() {
            module.append_left(offset, format!("\n{}\n", state.compositions.join("\n")))?;
        }

        let names: Vec<String> = [
            (state.uses_appearance, "Appearance", &state.appearance),
            (state.uses_composition, "Composition", &state.composition),
            (
                state.uses_composition_html,
                "CompositionHtml",
                &state.composition_html,
            ),
            (
                state.uses_conditional_recipe,
                "ConditionalRecipe",
                &state.conditional_recipe,
            ),
            (state.uses_html, "Html", &state.html),
            (
                state.uses_payload_recipe,
                "PayloadRecipe",
                &state.payload_recipe,
            ),
            (state.callable, "Props", &state.runtime),
            (state.uses_recipe, "Recipe", &state.recipe),
            (state.uses_selection, "Selection", &state.selection),
            (variables, "Variable", &state.variables),
        ]
        .into_iter()
        .filter(|(used, _, _)| *used)
        .map(|(_, export, local)| format!("{export} as {local}"))
        .collect();

        // Constant compositions import nothing.
        if !names.is_empty() {
            module.append_left(
                offset,
                format!("\nimport {{ {} }} from 'zyzz/runtime';\n", names.join(", ")),
            )?;
        }

        Ok(())
    }

    /// Maps each rule, selector, condition, and declaration of the module stylesheet to its
    /// authored location.
    fn css_map(
        &self,
        content: &Arc<str>,
        definitions: &FxHashMap<u32, &'a ObjectExpression<'a>>,
        lines: &Lines<'_>,
        module_id: &str,
        vars: Option<&[(Arc<str>, Scope)]>,
    ) -> Result<EncodedSourceMap> {
        let extracted = self.extracted;
        let emitted = self.emitted;
        let source = self.parsed.source;
        let mut map = GenMapping::new(Some(&format!("{module_id}.css")));

        map.set_source_content(module_id, Some(Arc::clone(content)));

        // A rule's owner is the first call whose class list holds its class. When calls and
        // compiled styles align, that is the call of the style that created the rule.
        let aligned = extracted.calls.len() == extracted.styles.styles.len()
            && extracted
                .calls
                .iter()
                .zip(&extracted.styles.styles)
                .all(|(call, style)| call.name == style.name);
        let mut owners: FxHashMap<&str, &Call<'a>> = FxHashMap::default();

        if !aligned {
            // Lists that needed no identities moved into the generator.
            let lists = if emitted.classes.is_empty() {
                &self.classes
            } else {
                &emitted.classes
            };

            owners.reserve(emitted.rules.len());

            for call in &extracted.calls {
                for name in split_spaces(
                    lists
                        .get(&call.name)
                        .map(String::as_str)
                        .unwrap_or_default(),
                ) {
                    if !owners.contains_key(name) {
                        owners.insert(name, call);
                    }
                }
            }
        }

        // Aligned owners index their styles directly.
        let styles: FxHashMap<&str, &NamedStyle> = if aligned {
            FxHashMap::default()
        } else {
            extracted
                .styles
                .styles
                .iter()
                .map(|style| (&*style.name, &**style))
                .collect()
        };
        let owner = |name: &str| -> Option<(&Call<'a>, Option<&NamedStyle>)> {
            if aligned {
                let index = *emitted.creators.get(name)?;

                Some((
                    extracted.calls.get(index)?,
                    extracted.styles.styles.get(index).map(|style| &**style),
                ))
            } else {
                let call = owners.get(name).copied()?;

                Some((call, styles.get(&*call.name).copied()))
            }
        };
        // A merged chain rule maps to the last level its body ends with.
        let chain_owners: FxHashMap<&str, &Call<'a>> = self
            .chains
            .iter()
            .filter_map(|chain| {
                let class = self.classes.get(&chain.name)?;
                let last = chain.levels.last()?;

                Some((
                    class.as_str(),
                    extracted.calls.iter().find(|call| call.name == *last)?,
                ))
            })
            .collect();
        let mut theme_owners: FxHashMap<&str, (u32, &str)> = FxHashMap::default();

        for call in &extracted.theme_calls {
            let mut names: Vec<&Arc<str>> = vec![&call.name];

            for name in call.members.iter().flat_map(js::Record::values) {
                if !names.contains(&name) {
                    names.push(name);
                }
            }

            for name in names {
                if let Some(class) = emitted.vars.get(name) {
                    theme_owners.insert(class, (call.start, name));
                }
            }
        }

        let mut linked_owners: FxHashMap<&str, &themes::Owner> = FxHashMap::default();

        for (key, owner) in self.owners.iter().flat_map(|owners| owners.iter()) {
            if let Some(class) = emitted.vars.get(key) {
                linked_owners.insert(class, owner);
            }
        }

        // Literal and scalar-theme rules each occupy one line at this boundary.
        let prefix = emitted.contribution_css.as_deref().unwrap_or_default();
        let contributions: Vec<(&contributions::Definition, Option<u32>)> = extracted
            .contributions
            .iter()
            .enumerate()
            .map(|(index, definition)| {
                (
                    definition,
                    extracted.contribution_starts.get(index).copied(),
                )
            })
            .collect();
        let mut line = 1;

        if let Some((_, start)) = contributions
            .iter()
            .find(|(definition, _)| matches!(&definition.kind, contributions::Kind::Layers { names } if !names.is_empty()))
        {
            if let Some(start) = start {
                map.add_mapping(&Mapping {
                    generated: Position { column: 0, line },
                    name: None,
                    original: Some(lines.position(*start)),
                    source: Some(module_id),
                });
            }

            line += 1;
        }

        let rank = |kind: &contributions::Kind| match kind {
            contributions::Kind::Import { .. } => 0,
            contributions::Kind::Namespace(_) => 1,
            _ => 2,
        };
        let mut sorted = contributions.clone();

        sorted.sort_by_key(|(definition, _)| rank(&definition.kind));

        for (definition, start) in sorted {
            if matches!(definition.kind, contributions::Kind::Layers { .. }) {
                continue;
            }

            let rendered = css::compile(
                &css::Options {
                    contributions: std::slice::from_ref(definition),
                    vars,
                    ..css::Options::default()
                },
                None,
            )?
            .contribution_css
            .unwrap_or_default();

            if rendered.is_empty() {
                continue;
            }

            for _ in rendered.split('\n') {
                if let Some(start) = start {
                    map.add_mapping(&Mapping {
                        generated: Position { column: 0, line },
                        name: None,
                        original: Some(lines.position(start)),
                        source: Some(module_id),
                    });
                }

                line += 1;
            }
        }

        let scoped = emitted.scoped_css.as_deref().unwrap_or(&emitted.css);
        let prefix_lines = if prefix.is_empty() {
            0
        } else {
            memchr::memchr_iter(b'\n', prefix.as_bytes()).count() + 1
        };
        // Calls can share a start, so owners are keyed by identity.
        let mut authored: FxHashMap<*const Call<'a>, Authored<'_>> = FxHashMap::default();
        let mut mapped_conditions: Vec<usize> = Vec::new();
        let mut condition_starts: Vec<usize> = Vec::new();
        let mut starts: Vec<usize> = Vec::new();
        let mut openers: FxHashMap<usize, usize> = FxHashMap::default();
        let generated = |column: u32, line: usize| Position {
            column,
            line: u32::try_from(line).unwrap_or(u32::MAX),
        };
        let unmapped = |map: &mut GenMapping, line: usize| {
            map.add_mapping(&Mapping {
                generated: generated(0, line),
                name: None,
                original: None,
                source: None,
            });
        };

        for (index, rule) in scoped
            .split('\n')
            .enumerate()
            .filter(|_| !scoped.is_empty())
        {
            let line = index + 1 + prefix_lines;
            openers.clear();

            // A plain class rule opens one block, which its selector starts.
            match simple_block(rule) {
                Some(brace) => {
                    condition_starts.clear();
                    condition_starts.push(0);
                    openers.insert(0, brace);
                }
                None => declaration_starts(rule, true, Some(&mut openers), &mut condition_starts),
            }

            let selector_start = condition_starts
                .iter()
                .copied()
                .find(|start| rule.as_bytes().get(*start) == Some(&b'.'))
                .unwrap_or(0);
            let Some(brace) = openers
                .get(&selector_start)
                .copied()
                .or_else(|| rule.find('{'))
            else {
                return Err(message("Emitted CSS rule has no block."));
            };
            let name = unescape(rule.get(selector_start + 1..brace).unwrap_or_default());

            if let Some(owner) = linked_owners.get(&*name) {
                map.set_source_content(&owner.module_id, Some(Arc::clone(&owner.source)));
                map.add_mapping(&Mapping {
                    generated: generated(0, line),
                    name: Some(&owner.call.name),
                    original: Some(end_of(&owner.source, owner.call.start)),
                    source: Some(&owner.module_id),
                });
                continue;
            }

            if let Some((start, owner)) = theme_owners.get(&*name) {
                map.add_mapping(&Mapping {
                    generated: generated(0, line),
                    name: Some(owner),
                    original: Some(lines.position(*start)),
                    source: Some(module_id),
                });
                continue;
            }

            // Packed theme declarations have no authored source in this graph, and scheme
            // selection rules accompany the scopes.
            if emitted.vars.values().any(|class| *class == name)
                || scheme::CLASSES.iter().any(|(_, class)| *class == name)
            {
                unmapped(&mut map, line);
                continue;
            }

            if rule.starts_with(":root{")
                || rule.starts_with(":where(*){--z-")
                || (rule.starts_with("@media ")
                    && (rule.contains(":root{")
                        || rule.contains(":where(*){--z-")
                        || emitted
                            .vars
                            .values()
                            .any(|class| rule.contains(&format!(".{class}{{")))))
            {
                unmapped(&mut map, line);
                continue;
            }

            if let Some(call) = chain_owners.get(&*name) {
                map.add_mapping(&Mapping {
                    generated: generated(0, line),
                    name: Some(&call.name),
                    original: Some(lines.position(call.start)),
                    source: Some(module_id),
                });
                continue;
            }

            let Some((call, owner_style)) = owner(&name) else {
                return Err(message("Emitted CSS rule has no owning style."));
            };
            let escaped = class_name::selector(&name);
            let selector_column = utf16_column(rule, selector_start);
            let selector_width = u32::try_from(js::utf16_len(&escaped) + 1).unwrap_or(u32::MAX);

            map.add_mapping(&Mapping {
                generated: generated(selector_column, line),
                name: Some(&call.name),
                original: Some(lines.position(call.start)),
                source: Some(module_id),
            });

            let body = rule.get(brace..).unwrap_or_default();

            // An owner's atomic rules share its authored locations, declaration order, and
            // conditions, so each owner reads them once.
            let key = std::ptr::from_ref(call);

            let entry = match authored.entry(key) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(vacant) => {
                    let Some(style) = owner_style else {
                        return Err(message("Emitted CSS rule has no owning style."));
                    };
                    let Some(definition) =
                        call.body.or_else(|| definitions.get(&call.start).copied())
                    else {
                        return Err(message("Emitted CSS rule has no authored definition."));
                    };
                    let mut entry = Authored::default();

                    locations(
                        definition,
                        call,
                        &mut entry.condition_nodes,
                        &mut entry.locations,
                    );
                    entry.declarations = declarations(style);
                    entry.used = vec![false; entry.declarations.len()];
                    collect_conditions(style, &mut entry.conditions);
                    vacant.insert(entry)
                }
            };

            mapped_conditions.clear();

            for start in &condition_starts {
                let condition = rule
                    .get(*start..openers.get(start).copied().unwrap_or(rule.len()))
                    .unwrap_or_default();
                let Some(index) = entry
                    .conditions
                    .iter()
                    .enumerate()
                    .position(|(index, value)| {
                        **value == *condition && !mapped_conditions.contains(&index)
                    })
                else {
                    continue;
                };
                let Some(node) = entry.condition_nodes.get(index) else {
                    continue;
                };

                mapped_conditions.push(index);

                let column = if *start > brace {
                    utf16_column(rule, *start) + selector_width
                        - (utf16_column(rule, brace) - selector_column)
                } else {
                    utf16_column(rule, *start)
                };

                map.add_mapping(&Mapping {
                    generated: generated(column, line),
                    name: Some(node.source_text(source)),
                    original: Some(lines.position(node.start)),
                    source: Some(module_id),
                });
            }

            declaration_starts(body, false, None, &mut starts);

            let mut cursor = 1;

            for (property_index, declaration) in entry.declarations.iter().enumerate() {
                if entry.used.get(property_index).copied().unwrap_or(true) {
                    continue;
                }

                let property = &*declaration.property;
                let Some(start) = starts.iter().copied().find(|start| {
                    *start >= cursor
                        && body
                            .get(*start..)
                            .is_some_and(|rest| declares(rest, property))
                }) else {
                    continue;
                };
                // Composed packed entries can expand differently from the composite's shorthands.
                let Some(location) = entry.locations.get(property_index) else {
                    continue;
                };

                if let Some(used) = entry.used.get_mut(property_index) {
                    *used = true;
                }

                map.add_mapping(&Mapping {
                    generated: generated(
                        selector_column + selector_width + utf16_column(body, start),
                        line,
                    ),
                    name: Some(&declaration.property),
                    original: Some(lines.position(*location)),
                    source: Some(module_id),
                });
                cursor = start + declaration_length(property);
            }
        }

        Ok(map.into_encoded_map())
    }
}

/// Whether a range starting at or before `start` ends at or after `end`, over ranges sorted by
/// start.
fn replaced(replacements: &[(u32, u32)], start: u32, end: u32) -> bool {
    let count = replacements.partition_point(|(candidate, _)| *candidate <= start);

    count > 0
        && replacements
            .get(count - 1)
            .is_some_and(|(_, last)| end <= *last)
}

/// JavaScript truthiness of static data.
fn truthy(value: &Data) -> bool {
    match value {
        Data::Bool(value) => *value,
        Data::Null | Data::Undefined => false,
        Data::Number(value) => *value != 0.0 && !value.is_nan(),
        Data::String(value) => !value.is_empty(),
        Data::Array(_)
        | Data::Binding(_)
        | Data::Expression(_)
        | Data::Object(_)
        | Data::Theme(_)
        | Data::Token(_) => true,
    }
}

/// Parses a JSON-encoded member path.
fn member_path(key: &str) -> Option<Vec<String>> {
    serde_json::from_str(key).ok()
}

/// `JSON.stringify` of `[name, class]` entries, with missing classes as `null`.
fn write_entries(entries: &[(String, Option<&String>)]) -> String {
    let mut output = String::from("[");

    for (index, (name, class)) in entries.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }

        output.push('[');
        js::write_string(&mut output, name);
        output.push(',');

        match class {
            Some(class) => js::write_string(&mut output, class),
            None => output.push_str("null"),
        }

        output.push(']');
    }

    output.push(']');
    output
}

/// Collects the authored locations of a definition's declarations in emitted order, and the
/// property keys of its conditions.
fn locations(
    node: &ObjectExpression<'_>,
    call: &Call<'_>,
    conditions: &mut Vec<Span>,
    output: &mut Vec<u32>,
) {
    for property in &node.properties {
        let ObjectPropertyKind::ObjectProperty(property) = property else {
            continue;
        };
        let value = unwrap(&property.value);
        // ESTree spells computed identifier keys as `Identifier` too.
        let key = match &property.key {
            PropertyKey::StaticIdentifier(identifier) => {
                Some(Cow::Borrowed(identifier.name.as_str()))
            }
            PropertyKey::Identifier(identifier) => Some(Cow::Borrowed(identifier.name.as_str())),
            key => key_literal(key),
        };

        if let Expression::ObjectExpression(value) = value {
            if key.as_deref() != Some("selectors") {
                conditions.push(property.key.span());
            }

            locations(value, call, conditions, output);
            continue;
        }

        let key = key.unwrap_or_default();

        if key == "typography"
            && let Some(count) = call
                .typography
                .as_ref()
                .and_then(|typography| typography.get(&property.span.start))
        {
            let queries = call
                .typography_queries
                .as_ref()
                .and_then(|queries| queries.get(&property.span.start))
                .copied()
                .unwrap_or_default();

            conditions.extend(std::iter::repeat_n(property.key.span(), queries as usize));
            output.extend(std::iter::repeat_n(property.span.start, *count as usize));
            continue;
        }

        let count = call
            .shorthands
            .as_ref()
            .and_then(|shorthands| shorthands.get(&*key))
            .map_or(1, |names| names.len());

        for _ in 0..count {
            match value {
                Expression::ArrayExpression(array) => output.extend(
                    array
                        .elements
                        .iter()
                        .filter(|element| !matches!(element, ArrayExpressionElement::Elision(_)))
                        .map(|element| element.span().start),
                ),
                _ => output.push(property.span.start),
            }
        }
    }
}
