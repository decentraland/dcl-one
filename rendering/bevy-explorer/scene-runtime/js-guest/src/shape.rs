//! A component's message as a bundle's own SDK has it, from the shape the rewrite read off
//! that SDK's codec in the bundle (`scene_rewrite/src/codecs.rs`).
//!
//! The core writes a value with a descriptor, reading each field off the object by its name,
//! and makes an object from bytes with one. Only a shape says which number a name is in the
//! bundle's SDK: with it a value is written as the SDK writes it, the same bytes the bundle
//! sends without the core. A component the core is given no shape of is not the core's to
//! write (`ecs::Sent::of`).
//!
//! A shape is its messages, `|` between, the component's first; a message is its fields in
//! the order the codec writes them, `,` between; a field is `number:property:how:type`, where
//! the property is `oneof.member` for a member of a oneof, `how` is when it is written
//! (`default`, `present`, `oneof`, `repeated`, `packed`) and the type is the writer's method
//! (`float`, `string` ...) or `#<message>`. The rewrite's `scene_rewrite/src/grammar.rs`, which
//! this reads shapes by, writes them so.

use std::{cell::RefCell, collections::HashMap};

use prost_reflect::{
    prost_types::{
        field_descriptor_proto::{Label, Type},
        DescriptorProto, FieldDescriptorProto, FileDescriptorProto, FileDescriptorSet,
        OneofDescriptorProto,
    },
    DescriptorPool, MessageDescriptor,
};

use crate::grammar::{self, How};

const PACKAGE: &str = "shape";

thread_local! {
    // each shape's descriptor, made once
    static MADE: RefCell<HashMap<String, MessageDescriptor>> = RefCell::default();
}

/// The descriptor of a shape's component message: none for a shape that is not whole, or has a
/// message inside itself.
///
/// Each shape's messages are in a package of their own (`shape<n>`, `n` counting the shapes
/// made): the writer and the reader keep what they make of a message by its full name.
pub(crate) fn descriptor(shape: &str) -> Option<MessageDescriptor> {
    MADE.with(|made| {
        let mut made = made.borrow_mut();
        if let Some(descriptor) = made.get(shape) {
            return Some(descriptor.clone());
        }
        let descriptor = made_of(shape, &format!("{PACKAGE}{}", made.len()))?;
        made.insert(shape.to_owned(), descriptor.clone());
        Some(descriptor)
    })
}

/// A property's name as a protocol file spells it: `snakeCase` as `snake_case`. The writer and
/// the reader make the property's name of that again, and the reader reads no other spelling.
fn snake(property: &str) -> String {
    let mut snake = String::with_capacity(property.len() + 4);
    for c in property.chars() {
        if c.is_ascii_uppercase() {
            snake.push('_');
        }
        snake.push(c.to_ascii_lowercase());
    }
    snake
}

fn scalar(method: &str) -> Option<Type> {
    Some(match method {
        "double" => Type::Double,
        "float" => Type::Float,
        "int32" => Type::Int32,
        "int64" => Type::Int64,
        "uint32" => Type::Uint32,
        "uint64" => Type::Uint64,
        "sint32" => Type::Sint32,
        "sint64" => Type::Sint64,
        "fixed32" => Type::Fixed32,
        "fixed64" => Type::Fixed64,
        "sfixed32" => Type::Sfixed32,
        "sfixed64" => Type::Sfixed64,
        "bool" => Type::Bool,
        "string" => Type::String,
        "bytes" => Type::Bytes,
        _ => return None,
    })
}

fn message(fields: &str, count: usize, package: &str) -> Option<DescriptorProto> {
    let mut made = DescriptorProto::default();
    let mut unions: Vec<String> = Vec::new();
    let mut optionals: Vec<String> = Vec::new();
    for field in fields
        .split(grammar::FIELDS)
        .filter(|field| !field.is_empty())
    {
        let grammar::Field {
            number,
            property,
            how,
            kind,
        } = grammar::Field::of(field)?;
        let mut proto = FieldDescriptorProto {
            number: Some(i32::try_from(number).ok()?),
            label: Some(Label::Optional as i32),
            ..FieldDescriptorProto::default()
        };
        match kind {
            grammar::Kind::Message(at) => {
                (at < count).then_some(())?;
                proto.set_type(Type::Message);
                proto.type_name = Some(format!(".{package}.M{at}"));
            }
            grammar::Kind::Scalar(method) => proto.set_type(scalar(method)?),
        }
        let name = match (how, property.union) {
            (How::Oneof, Some(union)) => {
                let member = property.member;
                let at = match unions.iter().position(|of| of == union) {
                    Some(at) => at,
                    None => {
                        unions.push(union.to_owned());
                        unions.len() - 1
                    }
                };
                proto.oneof_index = Some(at as i32);
                member
            }
            (_, Some(_)) | (How::Oneof, None) => return None,
            (How::Present, None) if !matches!(proto.r#type(), Type::Message) => {
                // an `optional` field: a oneof of its own, after the real ones
                optionals.push(property.member.to_owned());
                proto.proto3_optional = Some(true);
                property.member
            }
            (How::Present | How::Default, None) => property.member,
            (How::Repeated | How::Packed, None) => {
                proto.set_label(Label::Repeated);
                // the writer packs every list of numbers, and no other
                let numbers = !matches!(proto.r#type(), Type::Message | Type::String | Type::Bytes);
                if numbers != (how == How::Packed) {
                    return None;
                }
                property.member
            }
            (How::Retired, None) => return None,
        };
        if name.is_empty() || name.contains('.') {
            return None;
        }
        proto.name = Some(snake(name));
        proto.json_name = Some(name.to_owned());
        made.field.push(proto);
    }
    // the oneofs of `optional` fields come after the real ones
    let real = unions.len();
    for (at, optional) in optionals.iter().enumerate() {
        let field = made
            .field
            .iter_mut()
            .find(|field| field.json_name() == optional)?;
        field.oneof_index = Some((real + at) as i32);
    }
    made.oneof_decl = unions
        .into_iter()
        .map(|name| snake(&name))
        .chain(optionals.iter().map(|name| format!("_{}", snake(name))))
        .map(|name| OneofDescriptorProto {
            name: Some(name),
            ..OneofDescriptorProto::default()
        })
        .collect();
    Some(made)
}

/// Whether some message is inside itself, however far down. A scene can hand the core a shape
/// of its own making, and the writer goes as deep as the value does.
fn circular(messages: &[DescriptorProto]) -> bool {
    let places: HashMap<&str, usize> = messages
        .iter()
        .enumerate()
        .map(|(at, message)| (message.name(), at))
        .collect();
    let inside = messages
        .iter()
        .map(|message| {
            let types = message.field.iter().filter_map(|field| {
                let (_, name) = field.type_name.as_deref()?.rsplit_once('.')?;
                places.get(name).copied()
            });
            types.collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    // take away each message with nothing inside it but what is taken away already
    let mut left = (0..messages.len()).collect::<Vec<_>>();
    let mut taken = vec![false; messages.len()];
    loop {
        let before = left.len();
        left.retain(|&at| {
            taken[at] = inside[at].iter().all(|&of| taken[of]);
            !taken[at]
        });
        if left.len() == before {
            return before > 0;
        }
    }
}

fn made_of(shape: &str, package: &str) -> Option<MessageDescriptor> {
    let messages = shape.split(grammar::MESSAGES).collect::<Vec<_>>();
    let mut file = FileDescriptorProto {
        name: Some("shape.proto".to_owned()),
        package: Some(package.to_owned()),
        syntax: Some("proto3".to_owned()),
        ..FileDescriptorProto::default()
    };
    for (at, fields) in messages.iter().enumerate() {
        let mut made = message(fields, messages.len(), package)?;
        made.name = Some(format!("M{at}"));
        file.message_type.push(made);
    }
    if circular(&file.message_type) {
        return None;
    }
    let pool =
        DescriptorPool::from_file_descriptor_set(FileDescriptorSet { file: vec![file] }).ok()?;
    pool.get_message_by_name(&format!("{package}.M0"))
}
