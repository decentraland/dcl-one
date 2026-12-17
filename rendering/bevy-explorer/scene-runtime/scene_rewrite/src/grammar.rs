//! How a shape is written: its messages, the component's own the first, each after a `|` but
//! the first; a message's fields, each after a `,` but the first; and a field as
//! `number:property:how:type`, the type a writer's method (`float`, `string` ...) or `#n`, the
//! `n`th message of the shape. Shapes are written by this module, of a bundle's codecs
//! (`codecs.rs`) and of the engine's protocol (`build.rs`), and read by it (`support.rs`, and
//! the guest's `js-guest/src/shape.rs`). It uses nothing but `std`, so that each can include it.

/// Between the messages of a shape.
pub const MESSAGES: char = '|';
/// Between the fields of a message.
pub const FIELDS: char = ',';

/// When a field is written.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum How {
    /// when it is not its type's default
    Default,
    /// when it is not `undefined`: an `optional` field, or a message
    Present,
    /// always: a member of a `oneof`, when it is the one the value has
    Oneof,
    /// once for each item of a list
    Repeated,
    /// a list, as one packed field, empty or not
    Packed,
    /// never: a number the protocol has taken a field out of and keeps from any other
    /// (`reserved`), which only the engine's shapes have, with no property or type
    Retired,
}

impl How {
    const ALL: [How; 6] = [
        How::Default,
        How::Present,
        How::Oneof,
        How::Repeated,
        How::Packed,
        How::Retired,
    ];

    /// As a shape has it.
    pub fn said(self) -> &'static str {
        match self {
            How::Default => "default",
            How::Present => "present",
            How::Oneof => "oneof",
            How::Repeated => "repeated",
            How::Packed => "packed",
            How::Retired => "retired",
        }
    }

    /// What a shape says.
    pub fn of(said: &str) -> Option<How> {
        How::ALL.into_iter().find(|how| how.said() == said)
    }

    pub fn is_a_list(self) -> bool {
        matches!(self, How::Repeated | How::Packed)
    }
}

/// A field of a shape.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Field<'s> {
    pub number: u32,
    /// its property, after the name of the `oneof` it is a member of and a `.`, if it is
    pub property: &'s str,
    pub how: How,
    pub kind: &'s str,
}

impl<'s> Field<'s> {
    /// A field as a shape has it.
    pub fn of(said: &'s str) -> Option<Self> {
        let [number, property, how, kind] = said.split(':').collect::<Vec<_>>()[..] else {
            return None;
        };
        Some(Field {
            number: number.parse().ok()?,
            property,
            how: How::of(how)?,
            kind,
        })
    }
}

impl std::fmt::Display for Field<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Field {
            number,
            property,
            how,
            kind,
        } = self;
        write!(f, "{number}:{property}:{}:{kind}", how.said())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_field_reads_as_it_is_written() {
        for how in How::ALL {
            let field = Field {
                number: 7,
                property: "shape.size",
                how,
                kind: "#2",
            };
            let said = field.to_string();
            assert_eq!(Field::of(&said), Some(field), "{said}");
        }
        for said in [
            "7:x:default",
            "x:x:default:float",
            "7:x:sometimes:float",
            "7:x:default:float:1",
        ] {
            assert_eq!(Field::of(said), None, "{said}");
        }
    }
}
