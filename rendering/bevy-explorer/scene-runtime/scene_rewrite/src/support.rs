//! Whether the engine can read what a bundle's components are written as.
//!
//! A bundle writes and reads each component as the SDK it was built with has it (`codecs.rs`),
//! and the engine as the protocol it was built of. What the engine has and the bundle has not is
//! harmless: the bundle never sends it, and passes over it. What the bundle has is the engine's
//! too, or the scene does what the engine does not know of or takes for something else: a
//! component or a field the engine has not got, a number that is of another type or is a list on
//! one side only, or a name that is another number's. A scene with one of those runs all the
//! same, and the player is told, whether or not it uses it. A number the protocol has retired
//! (`reserved`) is one the engine knows to pass over.

use std::collections::{BTreeMap, HashMap};

use crate::grammar::{self, How, Kind};

/// What the engine reads each component as (`build.rs`).
const ENGINE: &str = include_str!(concat!(env!("OUT_DIR"), "/engine_shapes.txt"));

/// The fields nothing is said of though the engine has them as something else, each as the
/// start of what a shape has of it: the component, then the field. A scene with one goes
/// without it.
///
/// - The bursts of SDK 7.22.3's particles, which 7.22.4 wrote another way. An entity whose
///   bursts the engine cannot read has no particles.
/// - Of what the engine alone writes, and a scene reads: the slots an avatar shows whatever
///   hides them, which builds of the SDK for the Explorer's own scenes had under another number
///   up to 7.28.1, and an emote command as early builds of SDK 7 had it.
const GONE_WITHOUT: [(&str, &str); 3] = [
    ("PBParticleSystem", "29:bursts:repeated:#"),
    ("PBAvatarEquippedData", "3:forceRender:repeated:string"),
    ("PBAvatarEmoteCommand", "1:emoteCommand:present:#"),
];

/// A field of a shape.
#[derive(Clone, Copy)]
struct Field<'s> {
    text: &'s str,
    number: u32,
    /// its name, without that of the oneof it is a member of
    name: &'s str,
    how: How,
    kind: Kind<'s>,
}

impl Field<'_> {
    /// Which type of the wire it is read as: the numbers written alike are one.
    fn wire(&self) -> &str {
        match self.kind {
            Kind::Scalar("int32" | "int64" | "uint32" | "uint64" | "bool") => "a whole number",
            Kind::Scalar("sint32" | "sint64") => "a signed whole number",
            Kind::Scalar("fixed32" | "sfixed32") => "a whole number of 4 bytes",
            Kind::Scalar("fixed64" | "sfixed64") => "a whole number of 8 bytes",
            Kind::Scalar("string" | "bytes") => "text",
            Kind::Message(_) => "a message",
            Kind::Scalar(kind) => kind,
        }
    }

    fn is_a_list(&self) -> bool {
        self.how.is_a_list()
    }

    fn said(&self) -> String {
        let list = if self.is_a_list() {
            "a list, each "
        } else {
            ""
        };
        format!("{list}{}", self.wire())
    }
}

/// The messages of a shape, each as its fields.
fn messages(shape: &str) -> Vec<Vec<Field<'_>>> {
    shape
        .split(grammar::MESSAGES)
        .map(|message| {
            message
                .split(grammar::FIELDS)
                .filter_map(|text| {
                    let field = grammar::Field::of(text)?;
                    Some(Field {
                        text,
                        number: field.number,
                        name: field.property.member,
                        how: field.how,
                        kind: field.kind,
                    })
                })
                .collect()
        })
        .collect()
}

/// The first field a scene and the engine know as something else, if there is one, of those that
/// are not gone without.
fn mismatch(component: &str, scene: &str, engine: &str, strict: bool) -> Option<String> {
    let (scene, engine) = (messages(scene), messages(engine));
    let inside = |field: &Field| match field.kind {
        Kind::Message(at) => Some(at),
        Kind::Scalar(_) => None,
    };
    // the messages to hold to one another, one of each side
    let mut pairs = vec![(0, 0)];
    let mut at = 0;
    while let Some(&(of_scene, of_engine)) = pairs.get(at) {
        let known = engine.get(of_engine)?;
        for field in scene.get(of_scene)? {
            let gone_without = |(of, start): &(&str, &str)| {
                of_scene == 0 && *of == component && field.text.starts_with(start)
            };
            if !strict && GONE_WITHOUT.iter().any(gone_without) {
                continue;
            }
            let Field { name, number, .. } = field;
            let moved = |other: &&Field| other.name == *name && other.number != *number;
            if let Some(other) = known.iter().find(moved) {
                return Some(format!(
                    "its `{name}` is field {number}, and the engine's is field {}",
                    other.number
                ));
            }
            let Some(other) = known.iter().find(|other| other.number == *number) else {
                return Some(format!(
                    "its field {number}, `{name}`, is none of the engine's"
                ));
            };
            if other.how == How::Retired {
                continue;
            }
            if field.wire() != other.wire() || field.is_a_list() != other.is_a_list() {
                return Some(format!(
                    "its field {number}, `{name}`, is {}, and the engine's, `{}`, is {}",
                    field.said(),
                    other.name,
                    other.said()
                ));
            }
            if let (Some(scene), Some(engine)) = (inside(field), inside(other)) {
                if !pairs.contains(&(scene, engine)) {
                    pairs.push((scene, engine));
                }
            }
        }
        at += 1;
    }
    None
}

/// The engine's shape of a component, for the core to write it in: without the numbers the
/// protocol has retired, which have nothing to write.
pub fn engine_shape(component: &str) -> Option<String> {
    let mut engine = grammar::table(ENGINE);
    let (_, shape) = engine.find(|(name, _)| *name == component)?;
    let fields = |message: &str| {
        let written = message.split(grammar::FIELDS).filter(|field| {
            grammar::Field::of(field).is_some_and(|field| field.how != How::Retired)
        });
        written
            .collect::<Vec<_>>()
            .join(&grammar::FIELDS.to_string())
    };
    let messages = shape.split(grammar::MESSAGES).map(fields);
    Some(
        messages
            .collect::<Vec<_>>()
            .join(&grammar::MESSAGES.to_string()),
    )
}

/// Whether the engine knows each component, and all of it, in the shape a bundle has it: if not,
/// which it does not and why. `strict` is without the fields a scene is let go without.
pub fn supported(shapes: &BTreeMap<&str, Vec<String>>, strict: bool) -> Result<(), String> {
    let engine = grammar::table(ENGINE);
    let engine = engine.collect::<HashMap<_, _>>();
    for (component, shapes) in shapes {
        let Some(engine) = engine.get(component) else {
            return Err(format!("{component}: the engine has no such component"));
        };
        for scene in shapes {
            if let Some(why) = mismatch(component, scene, engine, strict) {
                return Err(format!("{component}: {why}"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ENGINES: &str = "1:at:present:#1,2:on:default:bool,3:shape.size:oneof:float,4:names:repeated:string,6:bursts:present:#2,7::retired:|1:x:default:float,2::retired:|1:values:repeated:#1";

    fn says(scene: &str) -> Option<String> {
        mismatch("PBThing", scene, ENGINES, false)
    }

    #[test]
    fn what_two_versions_of_the_protocol_may_differ_in_is_supported() {
        for scene in [
            ENGINES,
            // less than the engine has
            "2:on:default:bool",
            // a number the protocol has retired, and one in a message
            "7:old:default:float",
            "1:at:present:#1|1:x:default:float,2:y:default:string",
            // another name, another moment it is written, and a number written alike
            "2:is_on:default:bool",
            "2:on:present:int32,3:size:default:float",
        ] {
            assert_eq!(says(scene), None, "{scene}");
        }
    }

    #[test]
    fn a_field_each_side_knows_as_something_else_is_not() {
        for (scene, why) in [
            ("2:on:default:float", "its field 2, `on`, is float"),
            ("4:names:default:string", "the engine's, `names`, is a list"),
            (
                "6:bursts:repeated:#1|1:x:default:float",
                "is a list, each a message",
            ),
            ("9:later:default:float", "its field 9, `later`, is none"),
            (
                "1:at:present:#1|3:z:default:float",
                "its field 3, `z`, is none",
            ),
            (
                "5:names:repeated:string",
                "its `names` is field 5, and the engine's is field 4",
            ),
            // and inside a message, however far down
            (
                "1:at:present:#1|1:x:default:string",
                "its field 1, `x`, is text",
            ),
            (
                "6:bursts:present:#1|1:values:repeated:#2|2:x:default:float",
                "its `x` is field 2",
            ),
        ] {
            let said = says(scene).unwrap_or_else(|| panic!("{scene} is taken"));
            assert!(said.contains(why), "{said}");
        }
    }

    #[test]
    fn a_message_inside_itself_is_held_to_its_own_once() {
        let nested = "1:inside:present:#0,2:x:default:float";
        assert_eq!(mismatch("PBThing", nested, nested, true), None);
    }

    #[test]
    fn a_scene_is_run_without_the_bursts_of_7_22_3() {
        let particles = |bursts: &str| {
            let shape = format!("1:active:present:bool,{bursts}");
            BTreeMap::from([("PBParticleSystem", vec![shape])])
        };
        let older = particles("29:bursts:repeated:#1|1:time:default:float");
        assert_eq!(supported(&older, false), Ok(()));
        assert!(supported(&older, true).is_err());
        // and without nothing else of them
        assert!(supported(&particles("29:bursts:default:float"), false).is_err());
    }

    #[test]
    fn a_scene_is_run_with_what_it_only_reads_under_another_number() {
        let older = [
            (
                "PBAvatarEquippedData",
                "1:wearableUrns:repeated:string,3:forceRender:repeated:string",
            ),
            (
                "PBAvatarEmoteCommand",
                "1:emoteCommand:present:#1|1:emoteUrn:default:string,2:loop:default:bool",
            ),
        ];
        let shapes = |of: &[(&'static str, &str)]| {
            let each = of
                .iter()
                .map(|(name, shape)| (*name, vec![(*shape).to_owned()]));
            each.collect::<BTreeMap<_, _>>()
        };
        assert_eq!(supported(&shapes(&older), false), Ok(()));
        for of in older {
            assert!(supported(&shapes(&[of]), true).is_err(), "{of:?}");
        }
        // one a scene writes is not let go
        let shape = [("PBAvatarShape", "12:forceRender:repeated:string")];
        assert!(supported(&shapes(&shape), false).is_err());
    }

    #[test]
    fn each_copy_of_a_component_is_held_to_the_engine() {
        let copies = |other: &str| {
            let shapes = ["1:src:default:string", other].map(str::to_owned);
            supported(
                &BTreeMap::from([("PBGltfContainer", shapes.to_vec())]),
                true,
            )
        };
        assert_eq!(copies("1:src:present:string"), Ok(()));
        assert!(copies("2:src:default:string").is_err());
    }

    #[test]
    fn a_component_the_engine_has_not_got_is_not_supported() {
        let shapes = BTreeMap::from([("PBNewest", vec!["1:x:default:float".to_owned()])]);
        assert!(supported(&shapes, false).is_err());
    }
}
