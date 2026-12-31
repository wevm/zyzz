//! String lists stored as one text. A slice of strings holds a pointer for each, and loading a
//! shared library relocates every pointer before the first call.

use std::cmp::Ordering;

/// Strings in one text, in authored order. [`strings!`](crate::strings) creates them.
#[derive(Clone, Copy, Debug)]
pub struct Strings {
    ends: &'static [u16],
    text: &'static str,
}

impl Strings {
    /// Pairs a text with the offset at which each of its strings ends.
    pub const fn new(ends: &'static [u16], text: &'static str) -> Self {
        Self { ends, text }
    }

    /// The string at a position.
    pub fn get(&self, index: usize) -> Option<&'static str> {
        let start = match index.checked_sub(1) {
            Some(previous) => *self.ends.get(previous)?,
            None => 0,
        };

        self.text
            .get(usize::from(start)..usize::from(*self.ends.get(index)?))
    }

    /// Every string in authored order.
    pub fn iter(&self) -> impl Iterator<Item = &'static str> {
        let mut start = 0;

        self.ends.iter().filter_map(move |end| {
            let string = self.text.get(start..usize::from(*end));

            start = usize::from(*end);
            string
        })
    }
}

/// Distinct strings sorted by bytes, which finds a string's position. [`names!`](crate::names)
/// creates them.
#[derive(Clone, Copy, Debug)]
pub struct Names {
    /// The first position of each ASCII initial, then the number of strings.
    initials: &'static [u16; 129],
    strings: Strings,
}

impl Names {
    /// Pairs sorted strings with the positions of their initials.
    pub const fn new(initials: &'static [u16; 129], strings: Strings) -> Self {
        Self { initials, strings }
    }

    /// The position of a string.
    pub fn position(&self, value: &str) -> Option<usize> {
        let initial = usize::from(*value.as_bytes().first()?);
        let mut low = usize::from(*self.initials.get(initial)?);
        let mut high = usize::from(*self.initials.get(initial + 1)?);

        while low < high {
            let middle = usize::midpoint(low, high);

            match self.strings.get(middle)?.cmp(value) {
                Ordering::Equal => return Some(middle),
                Ordering::Greater => high = middle,
                Ordering::Less => low = middle + 1,
            }
        }

        None
    }
}

/// The offsets at which strings end once they are concatenated.
///
/// # Panics
///
/// Panics at compile time when the text passes 64 KiB.
pub const fn ends<const N: usize>(values: &[&str; N]) -> [u16; N] {
    let mut ends = [0; N];
    let mut index = 0;
    let mut offset = 0;

    while index < N {
        offset += values[index].len();
        assert!(offset <= u16::MAX as usize);

        #[expect(
            clippy::cast_possible_truncation,
            reason = "The assertion above bounds the offset."
        )]
        {
            ends[index] = offset as u16;
        }

        index += 1;
    }

    ends
}

/// The position of the first string with each ASCII initial.
///
/// # Panics
///
/// Panics at compile time for a string that is empty or starts outside ASCII.
pub const fn initials<const N: usize>(values: &[&str; N]) -> [u16; 129] {
    let mut initials = [0; 129];
    let mut index = 0;
    let mut initial = 0;

    while initial < initials.len() {
        while index < N && (values[index].as_bytes()[0] as usize) < initial {
            index += 1;
        }

        assert!(index == N || initial < 128);

        #[expect(
            clippy::cast_possible_truncation,
            reason = "A list's text holds fewer strings than its 64 KiB of bytes."
        )]
        {
            initials[initial] = index as u16;
        }

        initial += 1;
    }

    initials
}

/// Creates [`Strings`](crate::internal::strings::Strings) from literals.
#[macro_export]
macro_rules! strings {
    ($($value:literal),* $(,)?) => {
        $crate::internal::strings::Strings::new(
            const { &$crate::internal::strings::ends(&[$($value),*]) },
            concat!($($value),*),
        )
    };
}

/// Creates [`Names`](crate::internal::strings::Names) from sorted literals.
#[macro_export]
macro_rules! names {
    ($($value:literal),* $(,)?) => {
        $crate::internal::strings::Names::new(
            const { &$crate::internal::strings::initials(&[$($value),*]) },
            $crate::strings![$($value),*],
        )
    };
}
