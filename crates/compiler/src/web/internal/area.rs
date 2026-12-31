//! Compares the box sides that two properties of one conflict domain set.

/// The sides, axes, or corners of a box that a property sets.
struct Area {
    /// Line aspects a border property sets, and one bit for every other property.
    aspects: u8,
    /// Properties that can set the same sides.
    family: &'static str,
    /// Whether the sides follow the writing mode.
    logical: bool,
    /// One bit for each side, from the top or block start clockwise.
    sides: u8,
}

/// Prefixes of box properties, each followed by its sides.
const FAMILIES: [&str; 7] = [
    "inset",
    "margin",
    "overflow",
    "overscroll-behavior",
    "padding",
    "scroll-margin",
    "scroll-padding",
];

/// Whether two declarations keep their authored result as separate rules in a stylesheet sorted
/// by property. They already follow the sorted order, or set different sides.
pub fn separable(earlier: &str, later: &str) -> bool {
    if earlier < later {
        return true;
    }

    let (Some(left), Some(right)) = (area(earlier), area(later)) else {
        return false;
    };

    if left.family != right.family || left.aspects & right.aspects == 0 {
        return true;
    }

    left.logical == right.logical && left.sides & right.sides == 0
}

fn area(property: &str) -> Option<Area> {
    let (family, rest) = match property {
        "bottom" | "left" | "right" | "top" => ("inset", property),
        "column-gap" => ("gap", "inline"),
        "gap" => ("gap", ""),
        "row-gap" => ("gap", "block"),
        _ => {
            if let Some(rest) = property.strip_prefix("border") {
                return border(rest);
            }

            FAMILIES.iter().find_map(|family| {
                let rest = property.strip_prefix(family)?;

                Some((
                    *family,
                    if rest.is_empty() {
                        rest
                    } else {
                        rest.strip_prefix('-')?
                    },
                ))
            })?
        }
    };

    sides(family, 1, rest)
}

/// Reads the part of a border property after `border`.
fn border(rest: &str) -> Option<Area> {
    if let Some(corner) = rest.strip_suffix("-radius") {
        let (logical, sides) = match corner {
            "" => (false, 0b1111),
            "-bottom-left" => (false, 0b1000),
            "-bottom-right" => (false, 0b0100),
            "-end-end" => (true, 0b0100),
            "-end-start" => (true, 0b1000),
            "-start-end" => (true, 0b0010),
            "-start-start" => (true, 0b0001),
            "-top-left" => (false, 0b0001),
            "-top-right" => (false, 0b0010),
            _ => return None,
        };

        return Some(Area {
            aspects: 1,
            family: "radius",
            logical,
            sides,
        });
    }

    let (aspects, rest) = [("-color", 0b001), ("-style", 0b010), ("-width", 0b100)]
        .into_iter()
        .find_map(|(suffix, aspect)| Some((aspect, rest.strip_suffix(suffix)?)))
        .unwrap_or((0b111, rest));

    sides(
        "border",
        aspects,
        if rest.is_empty() {
            rest
        } else {
            rest.strip_prefix('-')?
        },
    )
}

fn sides(family: &'static str, aspects: u8, rest: &str) -> Option<Area> {
    let (logical, sides) = match rest {
        "" => (false, 0b1111),
        "block" => (true, 0b0101),
        "block-end" => (true, 0b0100),
        "block-start" => (true, 0b0001),
        "bottom" => (false, 0b0100),
        "inline" => (true, 0b1010),
        "inline-end" => (true, 0b0010),
        "inline-start" => (true, 0b1000),
        "left" => (false, 0b1000),
        "right" => (false, 0b0010),
        "top" => (false, 0b0001),
        "x" => (false, 0b1010),
        "y" => (false, 0b0101),
        _ => return None,
    };

    Some(Area {
        aspects,
        family,
        logical,
        sides,
    })
}
