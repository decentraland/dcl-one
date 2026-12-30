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

/// Where on a value a field is: a property, or a member of a `oneof` (`oneof.member`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Property<'s> {
    pub union: Option<&'s str>,
    pub member: &'s str,
}

impl<'s> Property<'s> {
    pub fn of(said: &'s str) -> Self {
        match said.split_once('.') {
            Some((union, member)) => Property {
                union: Some(union),
                member,
            },
            None => Property {
                union: None,
                member: said,
            },
        }
    }
}

impl std::fmt::Display for Property<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.union {
            Some(union) => write!(f, "{union}.{}", self.member),
            None => f.write_str(self.member),
        }
    }
}

/// What a field is written as: a writer's method (`float`, `string` ...), or the `n`th message
/// of the shape (`#n`). A retired number's is empty.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind<'s> {
    Scalar(&'s str),
    Message(usize),
}

impl<'s> Kind<'s> {
    pub fn of(said: &'s str) -> Option<Self> {
        match said.strip_prefix('#') {
            Some(at) => Some(Kind::Message(at.parse().ok()?)),
            None => Some(Kind::Scalar(said)),
        }
    }
}

impl Kind<'_> {
    /// Whether a list of it is written as one packed field: a list of numbers is, one of text
    /// or of messages is not.
    pub fn packs(self) -> bool {
        matches!(self, Kind::Scalar(method) if !matches!(method, "string" | "bytes"))
    }
}

impl std::fmt::Display for Kind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Kind::Scalar(method) => f.write_str(method),
            Kind::Message(at) => write!(f, "#{at}"),
        }
    }
}

/// A field of a shape.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Field<'s> {
    pub number: u32,
    pub property: Property<'s>,
    pub how: How,
    pub kind: Kind<'s>,
}

impl<'s> Field<'s> {
    /// A field as a shape has it.
    pub fn of(said: &'s str) -> Option<Self> {
        let [number, property, how, kind] = said.split(':').collect::<Vec<_>>()[..] else {
            return None;
        };
        Some(Field {
            number: number.parse().ok()?,
            property: Property::of(property),
            how: How::of(how)?,
            kind: Kind::of(kind)?,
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

/// Between a component's name and its shape where the guest's core is handed one to write in
/// (`name:shape`).
pub const NAMED: char = ':';

/// A component's name and its shape, as the guest's core is handed them.
pub fn named(name: &str, shape: &str) -> String {
    format!("{name}{NAMED}{shape}")
}

/// What `named` makes, as the name and the shape.
#[allow(
    dead_code,
    reason = "the guest's core reads it (`js-guest/src/ecs.rs`)"
)]
pub fn of_named(kind: &str) -> Option<(&str, &str)> {
    kind.split_once(NAMED)
}

/// Between a component's name and its shape in a table of them, a line each (the engine's,
/// `build.rs`).
pub const TABLE: char = '\t';

/// A table's lines: each component's name and its shape.
pub fn table(text: &str) -> impl Iterator<Item = (&str, &str)> {
    text.lines().filter_map(|line| line.split_once(TABLE))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_field_reads_as_it_is_written() {
        let properties = [
            Property {
                union: Some("shape"),
                member: "size",
            },
            Property {
                union: None,
                member: "size",
            },
        ];
        for how in How::ALL {
            for property in properties {
                for kind in [Kind::Message(2), Kind::Scalar("float")] {
                    let field = Field {
                        number: 7,
                        property,
                        how,
                        kind,
                    };
                    let said = field.to_string();
                    assert_eq!(Field::of(&said), Some(field), "{said}");
                }
            }
        }
        assert_eq!(
            Field::of("7:shape.size:oneof:#2").map(|field| (field.property.union, field.kind)),
            Some((Some("shape"), Kind::Message(2)))
        );
        for said in [
            "7:x:default",
            "x:x:default:float",
            "7:x:sometimes:float",
            "7:x:default:float:1",
            "7:x:present:#x",
        ] {
            assert_eq!(Field::of(said), None, "{said}");
        }
        assert_eq!(
            of_named(&named("PBA", "1:x:default:float|1:y:present:#1")),
            Some(("PBA", "1:x:default:float|1:y:present:#1"))
        );
        assert!(Kind::Scalar("float").packs() && Kind::Scalar("int32").packs());
        for kind in [
            Kind::Scalar("string"),
            Kind::Scalar("bytes"),
            Kind::Message(1),
        ] {
            assert!(!kind.packs(), "{kind}");
        }
        let table = table("PBA\t1:x:default:float\nPBB\t1:y:present:#1|1:z:default:bool\n");
        assert_eq!(
            table.collect::<Vec<_>>(),
            [
                ("PBA", "1:x:default:float"),
                ("PBB", "1:y:present:#1|1:z:default:bool")
            ]
        );
    }
}
