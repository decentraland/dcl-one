//! What the engine reads each component of the SDK as, from the protocol it is built of, as the
//! shapes a bundle's own codecs are read as (`src/codecs.rs`): `engine_shapes.txt`, a line to a
//! message, of its name, a tab and its shape. `src/support.rs` holds a bundle's to them.

use std::{collections::HashMap, env, path::PathBuf, process::Command};

use grammar::How;

use prost::Message;
use prost_types::{
    field_descriptor_proto::{Label, Type},
    DescriptorProto, FieldDescriptorProto, FileDescriptorSet,
};

#[allow(dead_code)]
#[path = "src/grammar.rs"]
mod grammar;

const COMPONENTS: &str = "decentraland.sdk.components";

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=DCL_ONE_ROOT");
    println!("cargo:rerun-if-env-changed=PROTOC");
    let root = env::var("DCL_ONE_ROOT").expect("DCL_ONE_ROOT: build from inside the repository");
    let proto = PathBuf::from(root).join("library/protocol/proto");
    println!("cargo:rerun-if-changed={}", proto.display());
    let files = std::fs::read_dir(proto.join("decentraland/sdk/components"))
        .expect("the SDK's component protos")
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|path| path.extension().is_some_and(|of| of == "proto"));
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let described = out.join("sdk_components.bin");
    let status = Command::new(env::var("PROTOC").unwrap_or_else(|_| "protoc".to_owned()))
        .arg(format!("--proto_path={}", proto.display()))
        .arg(format!("--descriptor_set_out={}", described.display()))
        .arg("--include_imports")
        .args(files)
        .status()
        .expect("protoc, to describe the SDK's components");
    assert!(status.success(), "protoc failed");

    let set = FileDescriptorSet::decode(std::fs::read(described).unwrap().as_slice()).unwrap();
    let mut messages = HashMap::new();
    for file in &set.file {
        for message in &file.message_type {
            named(message, &format!(".{}", file.package()), &mut messages);
        }
    }
    let mut shapes = messages
        .keys()
        .filter_map(|name| {
            let component = name.strip_prefix(&format!(".{COMPONENTS}."))?;
            (!component.contains('.')).then(|| {
                let shape = shape_of(name, &messages);
                format!("{component}{}{shape}\n", grammar::TABLE)
            })
        })
        .collect::<Vec<_>>();
    shapes.sort();
    std::fs::write(out.join("engine_shapes.txt"), shapes.concat()).unwrap();
}

/// Every message by its whole name, those inside others among them.
fn named<'p>(
    message: &'p DescriptorProto,
    within: &str,
    messages: &mut HashMap<String, &'p DescriptorProto>,
) {
    let name = format!("{within}.{}", message.name());
    for inside in &message.nested_type {
        named(inside, &name, messages);
    }
    messages.insert(name, message);
}

fn shape_of(name: &str, messages: &HashMap<String, &DescriptorProto>) -> String {
    // the messages of the shape, the component's own the first
    let mut order = vec![name.to_owned()];
    let mut shape = Vec::new();
    while let Some(name) = order.get(shape.len()) {
        let message = messages[name];
        // a number the protocol had a field of once, and keeps from being given to another
        let retired = message.reserved_range.iter();
        let retired = retired.flat_map(|range| range.start()..range.end());
        let fields = message
            .field
            .iter()
            .map(|field| said(field, message, &mut order))
            .chain(retired.map(|number| {
                let retired = grammar::Field {
                    number: number as u32,
                    property: grammar::Property {
                        union: None,
                        member: "",
                    },
                    how: How::Retired,
                    kind: grammar::Kind::Scalar(""),
                };
                retired.to_string()
            }))
            .collect::<Vec<_>>();
        shape.push(fields.join(&grammar::FIELDS.to_string()));
    }
    shape.join(&grammar::MESSAGES.to_string())
}

/// A field as a shape has it, `number:property:how:type`.
fn said(
    field: &FieldDescriptorProto,
    message: &DescriptorProto,
    order: &mut Vec<String>,
) -> String {
    let method = field
        .r#type()
        .as_str_name()
        .trim_start_matches("TYPE_")
        .to_lowercase();
    let kind = match field.r#type() {
        // the SDK writes an enum's number
        Type::Enum => grammar::Kind::Scalar("int32"),
        Type::Message => {
            let name = field.type_name().to_owned();
            let at = order.iter().position(|of| *of == name).unwrap_or_else(|| {
                order.push(name);
                order.len() - 1
            });
            grammar::Kind::Message(at)
        }
        _ => grammar::Kind::Scalar(&method),
    };
    let member = field.json_name();
    let union = field
        .oneof_index
        .filter(|_| !field.proto3_optional())
        .map(|at| message.oneof_decl[at as usize].name());
    // proto3 packs a list of numbers unless told not to
    let packed = !matches!(
        field.r#type(),
        Type::Message | Type::String | Type::Bytes | Type::Group
    ) && field.options.as_ref().and_then(|options| options.packed) != Some(false);
    let (union, how) = match (field.label(), union) {
        (Label::Repeated, _) if packed => (None, How::Packed),
        (Label::Repeated, _) => (None, How::Repeated),
        (_, Some(union)) => (Some(union), How::Oneof),
        _ if field.proto3_optional() || field.r#type() == Type::Message => (None, How::Present),
        _ => (None, How::Default),
    };
    let field = grammar::Field {
        number: field.number() as u32,
        property: grammar::Property { union, member },
        how,
        kind,
    };
    field.to_string()
}
