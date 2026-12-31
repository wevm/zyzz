//! Names atomic declarations with readable values and scoped conflict identities.
//!
//! The unit registry shares declaration-unit names across the compilations of one graph. It is a
//! plain value owned by the graph: each compilation borrows it through a [`Units`] scope, and a
//! cached compilation registers its recorded decisions with [`Registry::restore`]. Graphs whose
//! stylesheets load as one derive shared names from content instead, so they need no registry.

use std::borrow::Cow;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};

use crate::internal::{identity, literal, schedule};
use crate::js;

/// Inputs for [`create`]. A context retains declaration ordering and module ownership.
#[derive(Clone, Copy, Debug, Default)]
pub struct CreateOptions<'a> {
    /// Complete declaration, including fallbacks and conditions.
    pub body: &'a str,
    /// Identity required when the declaration cannot share a global rule.
    pub context: Option<&'a str>,
    /// Optional consumer-owned configuration namespace.
    pub namespace: Option<&'a str>,
    /// Authoring property spelling.
    pub property: &'a str,
    /// Module identity of a shared declaration. Each module delivers its own stylesheet, so a
    /// rule named alike in two modules would take the cascade position of the later one.
    pub qualifier: Option<&'a str>,
    /// Ordered declaration slot inside a contextual style.
    pub slot: Option<usize>,
}

/// Length of a namespaced qualifier, matching the module qualifiers of graph compilations.
const QUALIFIER: usize = 6;

/// Starts the body in the key of a shared unit with conditions.
pub const CONDITIONAL: char = '\n';

/// Starts the key of a unit that keeps its place in its module, unlike a shared unit's key.
pub const CONTEXTUAL: char = '\u{1}';

/// Readable property prefixes for common declarations.
const ALIASES: [(&str, &str); 15] = [
    ("backgroundColor", "bg"),
    ("color", "text"),
    ("height", "h"),
    ("margin", "m"),
    ("marginBottom", "mb"),
    ("marginLeft", "ml"),
    ("marginRight", "mr"),
    ("marginTop", "mt"),
    ("opacity", "opacity"),
    ("padding", "p"),
    ("paddingBottom", "pb"),
    ("paddingLeft", "pl"),
    ("paddingRight", "pr"),
    ("paddingTop", "pt"),
    ("width", "w"),
];

/// Flex and grid also name shorthand properties, so these keep their display prefix only when
/// absent from this list.
const DISPLAYS: [&str; 6] = [
    "block",
    "inline",
    "inline-block",
    "inline-flex",
    "inline-grid",
    "none",
];

/// Interaction states named in readable atomic identities.
const STATES: [&str; 5] = ["hover", "focus", "focus-visible", "active", "disabled"];

/// One-letter codes of the properties most styles set, sorted by property. The letters `q`, `u`,
/// `v`, `x`, `y`, and `z` start the two-character codes of [`CODED`], so no code starts another.
const INITIALS: [(&str, char); 20] = [
    ("align-items", 'a'),
    ("background-color", 'b'),
    ("border-color", 'e'),
    ("border-radius", 'r'),
    ("border-style", 'n'),
    ("border-width", 'k'),
    ("box-sizing", 's'),
    ("color", 'c'),
    ("display", 'd'),
    ("flex-direction", 'i'),
    ("font-size", 'f'),
    ("font-weight", 't'),
    ("gap", 'g'),
    ("height", 'h'),
    ("justify-content", 'j'),
    ("line-height", 'l'),
    ("margin", 'm'),
    ("padding", 'p'),
    ("position", 'o'),
    ("width", 'w'),
];

/// First letters of the two-character codes.
const LEADS: &[u8] = b"quvxyz";

/// Sorted properties with two-character codes: a letter of [`LEADS`], then a base 36 digit. The
/// last codes, `zy` and `zz`, mark conditional units and every other declaration.
const CODED: [&str; 200] = [
    "accent-color",
    "align-content",
    "align-self",
    "animation",
    "animation-delay",
    "animation-direction",
    "animation-duration",
    "animation-fill-mode",
    "animation-iteration-count",
    "animation-name",
    "animation-play-state",
    "animation-timing-function",
    "appearance",
    "aspect-ratio",
    "backdrop-filter",
    "backface-visibility",
    "background",
    "background-image",
    "background-position",
    "background-repeat",
    "background-size",
    "border",
    "border-block-end-width",
    "border-block-start-width",
    "border-bottom",
    "border-bottom-color",
    "border-bottom-left-radius",
    "border-bottom-right-radius",
    "border-bottom-style",
    "border-bottom-width",
    "border-collapse",
    "border-end-end-radius",
    "border-end-start-radius",
    "border-inline-end-color",
    "border-inline-end-style",
    "border-inline-end-width",
    "border-inline-start-color",
    "border-inline-start-style",
    "border-inline-start-width",
    "border-left",
    "border-left-color",
    "border-left-style",
    "border-left-width",
    "border-right",
    "border-right-color",
    "border-right-style",
    "border-right-width",
    "border-spacing",
    "border-start-end-radius",
    "border-start-start-radius",
    "border-top",
    "border-top-color",
    "border-top-left-radius",
    "border-top-right-radius",
    "border-top-style",
    "border-top-width",
    "bottom",
    "box-shadow",
    "caret-color",
    "clip",
    "clip-path",
    "color-scheme",
    "column-gap",
    "contain",
    "container-name",
    "container-type",
    "content",
    "content-visibility",
    "cursor",
    "fill",
    "filter",
    "flex",
    "flex-basis",
    "flex-flow",
    "flex-grow",
    "flex-shrink",
    "flex-wrap",
    "float",
    "font",
    "font-family",
    "font-feature-settings",
    "font-style",
    "font-variant-numeric",
    "grid-area",
    "grid-auto-columns",
    "grid-auto-flow",
    "grid-auto-rows",
    "grid-column",
    "grid-column-end",
    "grid-column-start",
    "grid-row",
    "grid-row-end",
    "grid-row-start",
    "grid-template-areas",
    "grid-template-columns",
    "grid-template-rows",
    "hyphens",
    "inset",
    "inset-block",
    "inset-inline",
    "inset-inline-end",
    "inset-inline-start",
    "isolation",
    "justify-items",
    "justify-self",
    "left",
    "letter-spacing",
    "list-style",
    "list-style-position",
    "list-style-type",
    "margin-block",
    "margin-block-end",
    "margin-block-start",
    "margin-bottom",
    "margin-inline",
    "margin-inline-end",
    "margin-inline-start",
    "margin-left",
    "margin-right",
    "margin-top",
    "mask-image",
    "max-height",
    "max-width",
    "min-height",
    "min-width",
    "mix-blend-mode",
    "object-fit",
    "object-position",
    "opacity",
    "order",
    "outline",
    "outline-color",
    "outline-offset",
    "outline-style",
    "outline-width",
    "overflow",
    "overflow-wrap",
    "overflow-x",
    "overflow-y",
    "overscroll-behavior",
    "overscroll-behavior-x",
    "overscroll-behavior-y",
    "padding-block",
    "padding-block-end",
    "padding-block-start",
    "padding-bottom",
    "padding-inline",
    "padding-inline-end",
    "padding-inline-start",
    "padding-left",
    "padding-right",
    "padding-top",
    "perspective",
    "place-content",
    "place-items",
    "place-self",
    "pointer-events",
    "resize",
    "right",
    "rotate",
    "row-gap",
    "scale",
    "scroll-behavior",
    "scroll-margin-top",
    "scroll-snap-align",
    "scroll-snap-type",
    "scrollbar-width",
    "stroke",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-width",
    "table-layout",
    "text-align",
    "text-decoration",
    "text-decoration-color",
    "text-decoration-line",
    "text-indent",
    "text-overflow",
    "text-shadow",
    "text-transform",
    "text-underline-offset",
    "text-wrap",
    "top",
    "touch-action",
    "transform",
    "transform-origin",
    "transition",
    "transition-delay",
    "transition-duration",
    "transition-property",
    "transition-timing-function",
    "translate",
    "user-select",
    "vertical-align",
    "visibility",
    "white-space",
    "will-change",
    "word-break",
    "z-index",
];

const _: () = assert!(
    CODED.len() < LEADS.len() * 36 - 1,
    "The last codes are reserved."
);

/// Longest value a shared name spells out. Longer values cost more bytes than their digest.
const SPELLED: usize = 12;

/// Creates a CSS identifier without embedding arbitrary CSS syntax.
pub fn create(options: &CreateOptions<'_>) -> String {
    let property: Cow<'_, str> = ALIASES
        .iter()
        .find(|(name, _)| *name == options.property)
        .map_or_else(
            || Cow::Owned(literal::name(options.property)),
            |(_, alias)| Cow::Borrowed(*alias),
        );
    let namespace = options.namespace.filter(|namespace| !namespace.is_empty());
    let mut output = String::with_capacity(options.body.len() + 16);

    output.push_str("z-");

    if let Some(namespace) = namespace {
        output.push_str(namespace);
        output.push('-');
    }

    if let Some(context) = options.context {
        output.push_str(context);
        output.push('-');
        encode_into(&mut output, &property);

        if let Some(slot) = options.slot {
            let _ = write!(output, "-{slot}");
        }

        return output;
    }

    if let Some(qualifier) = options.qualifier.filter(|qualifier| !qualifier.is_empty()) {
        output.push_str(qualifier);
        output.push('-');
    }

    let condition = state(options.body);
    let body = condition.map_or(options.body, |(_, inner)| inner);
    let name = literal::name(options.property);
    let value = body
        .strip_prefix(name.as_str())
        .and_then(|rest| rest.strip_prefix(':'))
        .filter(|_| body.ends_with(';'))
        .map_or("", |rest| {
            rest.get(..rest.len().saturating_sub(1)).unwrap_or_default()
        });
    let simple = (1..=24).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    let fallback = if value.is_empty() { body } else { value };

    if let Some((state, _)) = condition {
        output.push_str(state);
        output.push('-');
    }

    if options.property == "display" && DISPLAYS.contains(&value) {
        escape_into(&mut output, value);
    } else if property.starts_with("--") {
        escape_into(&mut output, "[");
        escape_into(&mut output, &property);
        escape_into(&mut output, ":");
        escape_into(&mut output, fallback);
        escape_into(&mut output, "]");
    } else {
        escape_into(&mut output, &property);
        output.push('-');

        if simple {
            escape_into(&mut output, value);
        } else {
            output.push('[');
            escape_into(&mut output, fallback);
            output.push(']');
        }
    }

    output
}

/// Matches `^&:(hover|focus|focus-visible|active|disabled)\{([^{}]+)\}$`.
fn state(body: &str) -> Option<(&'static str, &str)> {
    let rest = body.strip_prefix("&:")?;
    let (state, rest) = STATES.iter().find_map(|state| {
        rest.strip_prefix(state)
            .and_then(|rest| rest.strip_prefix('{'))
            .map(|rest| (*state, rest))
    })?;
    let inner = rest.strip_suffix('}')?;

    (!inner.is_empty() && !inner.contains(['{', '}'])).then_some((state, inner))
}

/// Replaces whitespace, underscores, quotes, and angle brackets with `_<hex>_`, which DOM class
/// tokens cannot otherwise contain reversibly.
fn escape_into(output: &mut String, value: &str) {
    for character in value.chars() {
        if js::is_whitespace(character) || matches!(character, '_' | '"' | '\'' | '<' | '>') {
            let _ = write!(output, "_{:x}_", u32::from(character));
        } else {
            output.push(character);
        }
    }
}

/// Encodes every UTF-16 code unit other than ASCII letters, digits, and `-` as `_<hex>_`, which
/// makes the encoded form injective.
pub(crate) fn encode_into(output: &mut String, value: &str) {
    if value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        output.push_str(value);
        return;
    }

    for character in value.chars() {
        if character.is_ascii_alphanumeric() || character == '-' {
            output.push(character);
            continue;
        }

        let mut units = [0_u16; 2];

        for unit in character.encode_utf16(&mut units) {
            let _ = write!(output, "_{unit:x}_");
        }
    }
}

/// Encodes a value like [`encode_into`].
pub(crate) fn encode(value: &str) -> String {
    let mut output = String::with_capacity(value.len());

    encode_into(&mut output, value);

    output
}

/// Names a shared unit from its key alone: `z`, the property's code, and the value. A value that
/// names cannot spell becomes `_` and a digest. The letter after `z` keeps these names apart from
/// every other generated name, and `zzy` marks units with conditions, which hosts sort last.
fn write_shared(output: &mut String, key: &str) {
    if key
        .split_once('\n')
        .is_some_and(|(_, body)| body.starts_with(CONDITIONAL))
    {
        output.push_str("zzy");
        identity::write_digest(output, key);
        return;
    }

    let declaration = key.strip_prefix('\n').and_then(|body| {
        let (property, value) = body.strip_suffix(';')?.split_once(':')?;
        let code = code(property)?;

        (!value.contains(';')).then_some((code, value))
    });

    output.push('z');

    let Some((code, value)) = declaration else {
        output.push_str("zz");
        identity::write_digest(output, key);
        return;
    };

    output.extend(code.into_iter().flatten());

    let start = output.len();

    if !spell(output, value) {
        output.truncate(start);
        output.push('_');
        identity::write_digest(output, key);
    }
}

/// The one or two characters that stand for a property in shared names.
fn code(property: &str) -> Option<[Option<char>; 2]> {
    if let Ok(index) = INITIALS.binary_search_by(|(name, _)| (*name).cmp(property)) {
        return INITIALS
            .get(index)
            .map(|(_, initial)| [Some(*initial), None]);
    }

    let index = CODED.binary_search(&property).ok()?;
    let lead = LEADS.get(index / 36).copied().map(char::from)?;
    let digit = char::from_digit(u32::try_from(index % 36).ok()?, 36)?;

    Some([Some(lead), Some(digit)])
}

/// Appends a value that maps to at most [`SPELLED`] identifier characters. Values hold no
/// uppercase letter, so each one stands for text that identifiers cannot hold or that repeats.
fn spell(output: &mut String, value: &str) -> bool {
    let end = output.len() + SPELLED;
    let (value, important) = value
        .strip_suffix("!important")
        .map_or((value, false), |value| (value, true));
    let mut rest = value.as_bytes();
    let mut digit = false;

    while let Some((&byte, after)) = rest.split_first() {
        rest = after;

        let character = match byte {
            b'p' if digit && rest.first() == Some(&b'x') => {
                rest = rest.get(1..).unwrap_or_default();
                'X'
            }
            b'0'..=b'9' | b'a'..=b'z' | b'-' => char::from(byte),
            b' ' => 'S',
            b'#' => 'H',
            b'%' => 'P',
            b'.' => 'D',
            _ => return false,
        };

        digit = byte.is_ascii_digit();
        output.push(character);

        if output.len() > end {
            return false;
        }
    }

    if important {
        output.push('I');
    }

    output.len() <= end
}

/// Escapes a generated class token for use as a CSS selector.
pub fn selector(value: &str) -> Cow<'_, str> {
    if value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Cow::Borrowed(value);
    }

    let mut output = String::with_capacity(value.len() + 8);

    for character in value.chars() {
        if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
            output.push(character);
        } else {
            let _ = write!(output, "\\{:x} ", u32::from(character));
        }
    }

    Cow::Owned(output)
}

/// A naming decision recorded so cached output can be validated against a later build.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Decision {
    /// Whether the name was introduced by an earlier compilation.
    pub borrowed: bool,
    /// Emitted class name.
    pub name: String,
}

/// Decisions keyed by namespace and body, in the order a compilation made them.
pub type Used = IndexMap<Box<str>, Decision, FxBuildHasher>;

/// Which owners' names a compilation may reuse.
#[derive(Clone, Debug, Default)]
pub enum Visibility {
    /// Names introduced by every owner, as in a graph compiled once with every module.
    #[default]
    All,
    /// No owner's. Equal bodies share the name their content derives, in every graph alike.
    Content {
        /// Whether the host joins the graph's rules into one stylesheet with shared ones sorted
        /// by property.
        sorted: bool,
    },
    /// Names introduced by these owners only. Graphs share one set per module closure.
    Owners(Arc<FxHashSet<Arc<str>>>),
}

/// A registered unit name and the compilation that introduced it.
#[derive(Clone, Debug)]
struct Entry {
    name: Box<str>,
    owner: Box<str>,
    /// Place of the owner's compilation in the naming order.
    position: usize,
}

/// Shares unit names across the compilations of one graph.
#[derive(Clone, Debug, Default)]
pub struct Registry {
    /// Each body's names, one for every owner that introduced its own, sorted by owner.
    names: FxHashMap<Box<str>, Vec<Entry>>,
}

impl Registry {
    /// Creates an empty name table.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a name as introduced by an owner, as an earlier compilation in this table would.
    pub fn insert(&mut self, key: &str, name: &str, owner: &str) {
        self.introduce(key, name, owner, 0);
    }

    fn introduce(&mut self, key: &str, name: &str, owner: &str, position: usize) {
        let entries = self.names.entry(key.into()).or_default();

        if let Err(index) = entries.binary_search_by(|entry| (*entry.owner).cmp(owner)) {
            entries.insert(
                index,
                Entry {
                    name: name.into(),
                    owner: owner.into(),
                    position,
                },
            );
        }
    }

    /// A borrowed name stays tied to the owner that introduced it, so later modules can resolve
    /// it. Of the visible owners, the first by identity names the body, so the choice depends on
    /// which owners are visible and not on the order other modules compiled in. A graph that
    /// merges several closures then names each module as the compile of its closure alone does.
    /// Compilations after `position` in the naming order may have run already and supply nothing.
    fn borrow(&self, key: &str, visible: &Visibility, position: usize) -> Option<&str> {
        let entries = self.names.get(key)?;
        let earlier = |entry: &&Entry| entry.position <= position;
        let entry = match visible {
            Visibility::All => entries.iter().find(earlier),
            Visibility::Content { .. } => None,
            // Every module can introduce a common body, while most closures hold few modules.
            Visibility::Owners(owners) if owners.len() < entries.len() => owners
                .iter()
                .filter_map(|owner| {
                    let index = entries
                        .binary_search_by(|entry| (*entry.owner).cmp(owner))
                        .ok()?;

                    Some((index, entries.get(index).filter(earlier)?))
                })
                .min_by_key(|(index, _)| *index)
                .map(|(_, entry)| entry),
            Visibility::Owners(owners) => entries
                .iter()
                .find(|entry| earlier(entry) && owners.contains(&*entry.owner)),
        };

        entry.map(|entry| &*entry.name)
    }

    /// Registers a cached compilation's names. Returns false, registering nothing, when compiling
    /// it now would choose different names.
    pub fn restore(&mut self, owner: &str, used: &Used, visible: &Visibility) -> bool {
        // No other compilation changes a name that content or a module qualifier determines.
        if matches!(visible, Visibility::Content { .. }) {
            return true;
        }

        for (key, decision) in used {
            let name = self.borrow(key, visible, 0);

            if name.is_some() != decision.borrowed {
                return false;
            }

            if name.is_some_and(|name| name != decision.name) {
                return false;
            }
        }

        for (key, decision) in used.iter().filter(|(_, decision)| !decision.borrowed) {
            self.insert(key, &decision.name, owner);
        }

        true
    }

    /// Names units for one compilation, whose qualifier keeps new names distinct.
    pub fn scope(&mut self, owner: &str, qualifier: &str, visible: Visibility) -> Units<'_> {
        Units {
            owner: owner.into(),
            qualifier: qualifier.into(),
            registry: Access::Owned(self),
            used: Used::default(),
            visible,
        }
    }
}

/// A registry that compilations running at once extend. Each finds exactly the names that the
/// compilations before it in graph order introduced, as compilations in turn would. A graph names
/// units by content or from the owners in a module's closure, never from every owner.
#[derive(Debug)]
pub struct Turns {
    /// Whether the compilation at each position named all its units.
    finished: Box<[AtomicBool]>,
    /// Position of each owner.
    positions: FxHashMap<Arc<str>, usize>,
    registry: Mutex<Registry>,
}

impl Turns {
    /// Creates an empty name table for compilations of these owners, in graph order.
    pub fn new(order: &[Arc<str>]) -> Self {
        Self {
            finished: order.iter().map(|_| AtomicBool::new(false)).collect(),
            positions: order
                .iter()
                .enumerate()
                .map(|(position, owner)| (Arc::clone(owner), position))
                .collect(),
            registry: Mutex::default(),
        }
    }

    /// Names units for the compilation at a position, like [`Registry::scope`]. Its first name
    /// waits until every earlier compilation it can see finished naming.
    pub fn scope(
        &self,
        position: usize,
        owner: &str,
        qualifier: &str,
        visible: Visibility,
    ) -> Units<'_> {
        Units {
            owner: owner.into(),
            qualifier: qualifier.into(),
            registry: Access::Turn(Turn {
                passed: false,
                position,
                ready: false,
                turns: self,
            }),
            used: Used::default(),
            visible,
        }
    }

    fn wait(&self, position: usize) {
        if let Some(finished) = self.finished.get(position) {
            schedule::wait(|| finished.load(Ordering::Acquire));
        }
    }
}

/// One compilation's place in the naming order.
#[derive(Debug)]
struct Turn<'a> {
    passed: bool,
    position: usize,
    /// Whether the earlier compilations it can see finished.
    ready: bool,
    turns: &'a Turns,
}

impl Turn<'_> {
    fn prepare(&mut self, visible: &Visibility) {
        if std::mem::replace(&mut self.ready, true) {
            return;
        }

        if let Visibility::Owners(owners) = visible {
            owners
                .iter()
                .filter_map(|owner| self.turns.positions.get(owner).copied())
                .filter(|position| *position < self.position)
                .for_each(|position| self.turns.wait(position));
        }
    }

    /// Lets later compilations read these names. One that failed passes too, so none waits for it.
    fn pass(&mut self) {
        if std::mem::replace(&mut self.passed, true) {
            return;
        }

        if let Some(finished) = self.turns.finished.get(self.position) {
            finished.store(true, Ordering::Release);
        }
    }
}

/// How a compilation reaches its registry.
#[derive(Debug)]
enum Access<'a> {
    Owned(&'a mut Registry),
    Turn(Turn<'a>),
}

impl Access<'_> {
    fn borrow(&mut self, key: &str, visible: &Visibility) -> Option<String> {
        if matches!(visible, Visibility::Content { .. }) {
            return None;
        }

        match self {
            Self::Owned(registry) => registry.borrow(key, visible, 0).map(str::to_owned),
            Self::Turn(turn) => {
                turn.prepare(visible);
                turn.turns
                    .registry
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .borrow(key, visible, turn.position)
                    .map(str::to_owned)
            }
        }
    }

    fn insert(&mut self, key: &str, name: &str, owner: &str) {
        match self {
            Self::Owned(registry) => registry.insert(key, name, owner),
            Self::Turn(turn) => turn
                .turns
                .registry
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .introduce(key, name, owner, turn.position),
        }
    }
}

/// One compilation's unit names over a borrowed registry.
#[derive(Debug)]
pub struct Units<'a> {
    owner: Box<str>,
    qualifier: Box<str>,
    registry: Access<'a>,
    used: Used,
    visible: Visibility,
}

impl Units<'_> {
    /// Names a declaration unit, reusing a visible earlier name for an equal body. The key is
    /// the namespace and the body joined by a line break, with [`CONDITIONAL`] before a body that
    /// holds conditions, or starts with [`CONTEXTUAL`].
    pub fn name(&mut self, key: &str, namespace: Option<&str>) -> String {
        // A repeated body keeps its name. Its first naming registered it, so a visible registry
        // now reports the name as borrowed, as a fresh lookup would.
        if let Some(decision) = self.used.get_mut(key) {
            decision.borrowed = self.registry.borrow(key, &self.visible).is_some();

            return decision.name.clone();
        }

        // Every distinct body consumes a slot, so own names never depend on reuse.
        let index = self.used.len();
        let content = matches!(self.visible, Visibility::Content { .. });
        let borrowed = self.registry.borrow(key, &self.visible);
        let is_borrowed = borrowed.is_some();
        // The underscore keeps unit names apart from readable names and anonymous scopes.
        let name = borrowed.unwrap_or_else(|| {
            let mut name = String::with_capacity(16);

            // Contextual units keep the qualifier and slot in every graph.
            if content && !key.starts_with(CONTEXTUAL) {
                write_shared(&mut name, key);
                return name;
            }

            name.push_str("z_");

            // A configuration namespace selects the qualifier instead of prefixing the name, so
            // two configurations stay apart without lengthening every class.
            match namespace.filter(|namespace| !namespace.is_empty()) {
                Some(namespace) => {
                    let mut key = String::with_capacity(namespace.len() + self.qualifier.len() + 1);

                    key.push_str(namespace);
                    key.push('\n');
                    key.push_str(&self.qualifier);

                    let compact = identity::compact(&key);

                    name.push_str(compact.get(compact.len() - QUALIFIER..).unwrap_or(&compact));
                }
                None => name.push_str(&self.qualifier),
            }

            name.push_str(&js::radix(index as u64, 36));
            name
        });

        if !is_borrowed && !content {
            self.registry.insert(key, &name, &self.owner);
        }

        self.used.insert(
            key.into(),
            Decision {
                borrowed: is_borrowed,
                name: name.clone(),
            },
        );

        name
    }

    /// Ends naming, so compilations that see these names can start while this one emits.
    pub fn finish(&mut self) {
        if let Access::Turn(turn) = &mut self.registry {
            turn.pass();
        }
    }

    /// Whether the host sorts shared rules by property.
    pub fn sorted(&self) -> bool {
        matches!(self.visible, Visibility::Content { sorted: true })
    }

    /// Module qualifier that keeps this compilation's new names distinct.
    pub fn qualifier(&self) -> &str {
        &self.qualifier
    }

    /// Hands over the chosen names, keyed by namespace and body, and whether each was reused.
    pub fn take(&mut self) -> Used {
        std::mem::take(&mut self.used)
    }
}

impl Drop for Units<'_> {
    fn drop(&mut self) {
        self.finish();
    }
}
