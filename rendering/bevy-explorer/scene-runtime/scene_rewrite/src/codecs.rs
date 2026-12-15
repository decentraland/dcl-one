//! The SDK's protobuf codecs: the shape each of a bundle's components is in, for the guest's
//! native core to write and read it as the bundle's own SDK does.
//!
//! The core writes a component's value with a descriptor, reading each field off the value by
//! its name, and makes values from bytes with one. A bundle's SDK has its own generated codecs,
//! of the protocol it was built from. Where that protocol and the engine's give a name another
//! number, type or presence, or one has a field the other has not, the engine's descriptor
//! writes the scene's value as other bytes than the bundle would. So the core is given the
//! bundle's own shape of each component it writes (`shape_of`, `js-guest/src/shape.rs`), and
//! writes the bytes the bundle sends without it; a component whose shape is not known is the
//! bundle's own codec's.
//!
//! A codec is known by its print (`print.rs`), learnt with what it writes from a build of each
//! SDK with its names kept (`learnt`): for each field, its number, where on the value it is,
//! when it is written and as what. When the tables are packed, each learnt codec of a
//! component is made a shape, with the print of it and of each codec it calls, in the order it
//! calls them (`natives`). A bundle's component is in a shape when the codec the bundle defines
//! it with is that one, and each codec that one calls is the one called there (`native_in`): a
//! print does not say which codecs a codec calls, and two that write alike have one print.

use std::collections::{BTreeMap, HashMap};

use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{walk, Visit},
    parser::Parser,
    span::SourceType,
    syntax::symbol::SymbolId,
};

use crate::{
    read::{Bound, Form, Found, Name},
    seams::Script,
};

/// Where the SDK's generated codecs are. (Its CommonJS build's, in `dist-cjs`, call one another
/// through the modules they import, and are not learnt: a component a bundle writes with one of
/// those is written by the bundle.)
const GENERATED: &str = "/dist/components/generated/pb/";
/// Where the codecs of its components are.
const COMPONENTS_AT: &str = "/dist/components/generated/pb/decentraland/sdk/components/";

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
    /// once for each entry of a map, as its entry message
    Map,
}

const HOWS: [(How, &str); 6] = [
    (How::Default, "default"),
    (How::Present, "present"),
    (How::Oneof, "oneof"),
    (How::Repeated, "repeated"),
    (How::Packed, "packed"),
    (How::Map, "map"),
];

/// What a field is written as.
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Kind {
    /// a scalar, by the writer's method (`float`, `int32`, `string` ...)
    Scalar(String),
    /// a message, by the codec of the same SDK that writes it
    Message(usize),
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Field {
    pub number: u32,
    /// the property it is on the value: `[name]`, or `[oneof, member]`
    pub path: Vec<String>,
    pub how: How,
    pub kind: Kind,
}

/// One message's codec, of one build of the SDK.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Codec {
    /// the name the SDK's generated code gives it (`PBMeshRenderer`, `PBMeshRenderer_BoxMesh`)
    pub name: String,
    /// the module it is in
    pub module: String,
    /// its `encode`'s print
    pub print: String,
    /// what it writes, in the order it writes it
    pub fields: Vec<Field>,
}

impl Codec {
    /// The component this codec is, by its message's name, if it is one: the message its file is
    /// named after (`PBMeshRenderer` in `mesh_renderer.gen.js`), and no other there
    /// (`PBAnimationState` in `animator.gen.js`).
    pub fn component(&self) -> Option<&str> {
        let (_, file) = self.module.split_once(COMPONENTS_AT)?;
        let file = file.strip_suffix(".gen.js")?.replace('_', "");
        let message = self.name.strip_prefix("PB")?;
        message
            .eq_ignore_ascii_case(&file)
            .then_some(self.name.as_str())
    }
}

/// What a generated namespace is given, `(function (a) { ... })(b || (b = {}))`: `b`.
fn given<'s>(script: &'s Script, namespace: &Found) -> Option<&'s Name> {
    if namespace.form == Form::Declaration || namespace.argument.is_none() {
        return None;
    }
    let names = &script.read.names;
    let name = names.get(names.partition_point(|name| name.start < namespace.end))?;
    script.text[namespace.end as usize..name.start as usize]
        .chars()
        .filter(|c| !c.is_whitespace())
        .eq(")(".chars())
        .then_some(name)
}

/// The codecs of a build of the SDK with its names kept. Each is a generated namespace,
/// `(function (PBName2) { function encode(message, writer) { ... } ... })(PBName || ...)`, and is
/// known by its `encode`.
pub fn learnt(reference: &Script) -> Result<Vec<Codec>, String> {
    let functions = &reference.read.functions;
    let names = &reference.read.names;
    let text = &reference.text;
    let mut found = Vec::new();
    for (index, function) in functions.iter().enumerate() {
        let Some(module) = reference.modules[index].as_deref() else {
            continue;
        };
        if !module.contains(GENERATED)
            || function.name.as_deref() != Some("encode")
            || function.form != Form::Declaration
        {
            continue;
        }
        let failed = |why: &str| format!("the codec at {} in {module}: {why}", function.start);
        // the namespace it is in, and what that is given: `(PBName || (PBName = {}))`
        let namespace = functions
            .iter()
            .filter(|outer| {
                outer.start < function.start
                    && outer.end > function.end
                    && outer.depth + 1 == function.depth
            })
            .max_by_key(|outer| outer.start)
            .ok_or_else(|| failed("it is in no function"))?;
        let given = given(reference, namespace)
            .ok_or_else(|| failed("it is not in a generated namespace"))?;
        let Bound::To(symbol) = given.bound else {
            return Err(failed("its namespace is given a name bound to nothing"));
        };
        found.push((
            index,
            symbol,
            text[given.start as usize..given.end as usize].to_owned(),
            module.to_owned(),
        ));
    }
    let by_symbol: HashMap<_, _> = found
        .iter()
        .enumerate()
        .map(|(at, (_, symbol, ..))| (*symbol, at))
        .collect();
    let codec_at = |at: u32| -> Option<usize> {
        let from = names.partition_point(|name| name.start < at);
        let name = names.get(from).filter(|name| name.start == at)?;
        match name.bound {
            Bound::To(symbol) => by_symbol.get(&symbol).copied(),
            _ => None,
        }
    };
    found
        .iter()
        .map(|(index, _, name, module)| {
            let function = &functions[*index];
            let fields = fields_of(
                &text[function.start as usize..function.end as usize],
                function.start,
                &codec_at,
            )
            .map_err(|why| format!("{name} in {module}: {why}"))?;
            Ok(Codec {
                name: name.clone(),
                module: module.clone(),
                print: reference.prints[*index].text.clone(),
                fields,
            })
        })
        .collect()
}

/// What an `encode` writes: `text` is the function, `offset` where it is in the script, and
/// `codec_at` which codec a name written at a place of the script is.
fn fields_of(
    text: &str,
    offset: u32,
    codec_at: &dyn Fn(u32) -> Option<usize>,
) -> Result<Vec<Field>, String> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, text, SourceType::cjs()).parse();
    if !parsed.diagnostics.is_empty() {
        return Err("it does not parse on its own".to_owned());
    }
    let [Statement::FunctionDeclaration(function)] = parsed.program.body.as_slice() else {
        return Err("it is not a function declaration".to_owned());
    };
    let parameter = |at: usize| match function.params.items.get(at).map(|item| &item.pattern) {
        Some(BindingPattern::BindingIdentifier(id)) => Some(id.name.to_string()),
        _ => None,
    };
    let (Some(message), Some(writer)) = (parameter(0), parameter(1)) else {
        return Err("it does not take a message and a writer".to_owned());
    };
    let mut walker = Fields {
        message,
        writer,
        offset,
        codec_at,
        guards: Vec::new(),
        unions: Vec::new(),
        cases: Vec::new(),
        loops: Vec::new(),
        maps: Vec::new(),
        packed: None,
        packed_item: false,
        fields: Vec::new(),
        error: None,
    };
    if let Some(body) = &function.body {
        walker.visit_function_body(body);
    }
    if let Some(error) = walker.error {
        return Err(error);
    }
    if walker.packed.is_some() {
        return Err("a packed list is not ended".to_owned());
    }
    Ok(walker.fields)
}

struct Fields<'c> {
    message: String,
    writer: String,
    offset: u32,
    codec_at: &'c dyn Fn(u32) -> Option<usize>,
    /// what each `a && b` or `if (a)` around says: the property it tests, and whether it tests
    /// for `undefined`
    guards: Vec<Option<(Vec<String>, bool)>>,
    /// the `oneof` each `switch (message.name?.$case)` around is of
    unions: Vec<Vec<String>>,
    /// the member each `case "member":` around is
    cases: Vec<String>,
    /// each `for (const item of message.list)` around: the item's name and the list
    loops: Vec<(String, Vec<String>)>,
    /// each `Object.entries(message.map).forEach(...)` around: the map
    maps: Vec<Vec<String>>,
    /// a packed list's tag, written and not yet ended, and whether an item of it was read
    packed: Option<u32>,
    packed_item: bool,
    fields: Vec<Field>,
    error: Option<String>,
}

fn argument<'b, 'a>(call: &'b CallExpression<'a>, at: usize) -> Option<&'b Expression<'a>> {
    call.arguments.get(at).and_then(Argument::as_expression)
}

fn member<'b, 'a>(expression: &'b Expression<'a>) -> Option<&'b StaticMemberExpression<'a>> {
    match expression {
        Expression::StaticMemberExpression(member) => Some(member),
        Expression::ChainExpression(chain) => match &chain.expression {
            ChainElement::StaticMemberExpression(member) => Some(member),
            _ => None,
        },
        _ => None,
    }
}

/// `<object>.<method>(...)`: the call's object and method.
fn method<'b, 'a>(call: &'b CallExpression<'a>) -> Option<(&'b Expression<'a>, &'b str)> {
    member(&call.callee).map(|member| (&member.object, member.property.name.as_str()))
}

fn call<'b, 'a>(expression: &'b Expression<'a>) -> Option<&'b CallExpression<'a>> {
    match expression {
        Expression::CallExpression(call) => Some(call),
        _ => None,
    }
}

/// `<writer>.uint32(<tag>)`: the tag.
fn tag(expression: &Expression<'_>) -> Option<u32> {
    let call = call(expression)?;
    let ("uint32", Some(Expression::NumericLiteral(number))) = (method(call)?.1, argument(call, 0))
    else {
        return None;
    };
    (number.value.fract() == 0.0 && number.value >= 0.0).then_some(number.value as u32)
}

/// `<writer>.uint32(<tag>).fork()`: the tag.
fn forked(expression: &Expression<'_>) -> Option<u32> {
    let (object, "fork") = method(call(expression)?)? else {
        return None;
    };
    tag(object)
}

fn undefined(expression: &Expression<'_>) -> bool {
    match expression {
        Expression::UnaryExpression(unary) => unary.operator == UnaryOperator::Void,
        Expression::Identifier(name) => name.name == "undefined",
        _ => false,
    }
}

/// The wire type a writer's method writes.
fn wire(method: &str) -> Option<u32> {
    Some(match method {
        "int32" | "uint32" | "sint32" | "int64" | "uint64" | "sint64" | "bool" => 0,
        "double" | "fixed64" | "sfixed64" => 1,
        "string" | "bytes" => 2,
        "float" | "fixed32" | "sfixed32" => 5,
        _ => return None,
    })
}

impl Fields<'_> {
    /// `message.a.b`: `[a, b]`.
    fn path(&self, expression: &Expression<'_>) -> Option<Vec<String>> {
        if let Expression::Identifier(name) = expression {
            return (name.name == self.message.as_str()).then(Vec::new);
        }
        let member = member(expression)?;
        let mut path = self.path(&member.object)?;
        path.push(member.property.name.to_string());
        Some(path)
    }

    /// What a test says of the value: the property it tests, and whether against `undefined`.
    fn guard(&self, test: &Expression<'_>) -> Option<(Vec<String>, bool)> {
        match test {
            Expression::BinaryExpression(binary) if binary.operator.is_equality() => {
                let (path, against) = match self.path(&binary.left) {
                    Some(path) => (path, &binary.right),
                    None => (self.path(&binary.right)?, &binary.left),
                };
                match path.split_last() {
                    // the length of bytes (and not a field called `length`)
                    Some((last, rest)) if last == "length" && !rest.is_empty() => {
                        Some((rest.to_vec(), false))
                    }
                    _ => Some((path, undefined(against))),
                }
            }
            Expression::UnaryExpression(unary) if unary.operator == UnaryOperator::LogicalNot => {
                self.guard(&unary.argument).map(|(path, _)| (path, false))
            }
            // a 64-bit number as a `Long`: `message.x.isZero()`
            Expression::CallExpression(call) => {
                let (object, _) = method(call)?;
                self.path(object).map(|path| (path, false))
            }
            _ => None,
        }
    }

    /// `message.name?.$case === "member"`, which a oneof of one member is written under in
    /// place of a `switch`: the oneof, and the member.
    fn case_of(&self, test: &Expression<'_>) -> Option<(Vec<String>, String)> {
        let Expression::BinaryExpression(binary) = test else {
            return None;
        };
        if !matches!(
            binary.operator,
            BinaryOperator::StrictEquality | BinaryOperator::Equality
        ) {
            return None;
        }
        let (on, member) = match (&binary.left, &binary.right) {
            (on, Expression::StringLiteral(member)) | (Expression::StringLiteral(member), on) => {
                (on, member.value.as_str()?.to_owned())
            }
            _ => return None,
        };
        let mut union = self.path(on)?;
        (union.pop().as_deref() == Some("$case")).then_some((union, member))
    }

    /// Walk what is written under a test: a member's case, or a test of a property.
    fn under(&mut self, test: &Expression<'_>, walk: impl FnOnce(&mut Self)) {
        match self.case_of(test) {
            Some((union, member)) => {
                self.unions.push(union);
                self.cases.push(member);
                walk(self);
                self.cases.pop();
                self.unions.pop();
            }
            None => {
                let guard = self.guard(test);
                self.guards.push(guard);
                walk(self);
                self.guards.pop();
            }
        }
    }

    fn fail(&mut self, why: String) {
        self.error.get_or_insert(why);
    }

    /// A field written with `tag`, of the value `value`.
    fn written(&mut self, tag: u32, value: &Expression<'_>, kind: Kind, packed: bool) {
        let number = tag >> 3;
        let expected = match &kind {
            Kind::Message(_) => Some(2),
            Kind::Scalar(_) if packed => Some(2),
            Kind::Scalar(method) => wire(method),
        };
        if expected != Some(tag & 7) {
            return self.fail(format!(
                "field {number} is written as {kind:?} with tag {tag}"
            ));
        }
        let looped = self.loops.last().cloned();
        let item = match (value, &looped) {
            (Expression::Identifier(name), Some((item, list))) if name.name == item.as_str() => {
                Some(list.clone())
            }
            _ => None,
        };
        let (path, how) = if packed {
            let Some((_, list)) = looped else {
                return self.fail(format!("packed field {number} is in no loop"));
            };
            (list, How::Packed)
        } else if let Some(list) = item {
            (list, How::Repeated)
        } else if let (Expression::ObjectExpression(_), Some(map)) = (value, self.maps.last()) {
            (map.clone(), How::Map)
        } else {
            let Some(path) = self.path(value).filter(|path| !path.is_empty()) else {
                return self.fail(format!("field {number} is not a property of the message"));
            };
            let case = match (self.unions.last(), self.cases.last()) {
                (Some(union), Some(case)) => {
                    let mut member = union.clone();
                    member.push(case.clone());
                    member == path
                }
                _ => false,
            };
            let how = if case {
                How::Oneof
            } else {
                match self.guards.last().cloned().flatten() {
                    Some((tested, true)) if tested == path => How::Present,
                    Some((tested, false)) if tested == path => How::Default,
                    _ => {
                        return self.fail(format!(
                            "field {number} is written without a test of whether it is set"
                        ))
                    }
                }
            };
            (path, how)
        };
        self.fields.push(Field {
            number,
            path,
            how,
            kind,
        });
    }
}

impl<'a> Visit<'a> for Fields<'_> {
    fn visit_logical_expression(&mut self, it: &LogicalExpression<'a>) {
        if it.operator != LogicalOperator::And {
            return walk::walk_logical_expression(self, it);
        }
        self.visit_expression(&it.left);
        self.under(&it.left, |this| this.visit_expression(&it.right));
    }

    fn visit_if_statement(&mut self, it: &IfStatement<'a>) {
        self.visit_expression(&it.test);
        self.under(&it.test, |this| this.visit_statement(&it.consequent));
        if let Some(alternate) = &it.alternate {
            self.visit_statement(alternate);
        }
    }

    fn visit_switch_statement(&mut self, it: &SwitchStatement<'a>) {
        self.visit_expression(&it.discriminant);
        // `switch (a && ..., b && ..., message.name?.$case)`
        let on = match &it.discriminant {
            Expression::SequenceExpression(sequence) => sequence.expressions.last(),
            other => Some(other),
        };
        let union = on
            .and_then(|on| self.path(on))
            .and_then(|mut path| (path.pop().as_deref() == Some("$case")).then_some(path));
        let Some(union) = union else {
            return self.fail("a switch is not on a oneof's case".to_owned());
        };
        self.unions.push(union);
        for case in &it.cases {
            let member = match &case.test {
                Some(Expression::StringLiteral(member)) => member.value.as_str().map(str::to_owned),
                _ => None,
            };
            let Some(member) = member else {
                if case.test.is_some() {
                    self.fail("a case is not a member's name".to_owned());
                }
                continue;
            };
            self.cases.push(member);
            for statement in &case.consequent {
                self.visit_statement(statement);
            }
            self.cases.pop();
        }
        self.unions.pop();
    }

    fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
        let item = match &it.left {
            ForStatementLeft::VariableDeclaration(declaration) => {
                match declaration.declarations.first().map(|first| &first.id) {
                    Some(BindingPattern::BindingIdentifier(id)) => Some(id.name.to_string()),
                    _ => None,
                }
            }
            _ => None,
        };
        let (Some(item), Some(list)) = (item, self.path(&it.right)) else {
            return self.fail("a loop is not over a list of the message".to_owned());
        };
        self.loops.push((item, list));
        self.visit_statement(&it.body);
        self.loops.pop();
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let Some((object, name)) = method(it) else {
            return walk::walk_call_expression(self, it);
        };
        // `Object.entries(message.map).forEach(([key, value]) => ...)`
        if name == "forEach" {
            let entries = call(object).and_then(|inner| {
                let (on, "entries") = method(inner)? else {
                    return None;
                };
                matches!(on, Expression::Identifier(id) if id.name == "Object")
                    .then(|| argument(inner, 0).and_then(|map| self.path(map)))
                    .flatten()
            });
            if let (Some(map), Some(each)) = (entries, argument(it, 0)) {
                self.maps.push(map);
                self.visit_expression(each);
                self.maps.pop();
                return;
            }
        }
        // `Codec.encode(value, writer.uint32(tag).fork())`
        if name == "encode" {
            if let (Expression::Identifier(codec), Some(value), Some(tag)) =
                (object, argument(it, 0), argument(it, 1).and_then(forked))
            {
                let Some(at) = (self.codec_at)(self.offset + codec.span.start) else {
                    return self.fail(format!("{} is not a codec", codec.name));
                };
                return self.written(tag, value, Kind::Message(at), false);
            }
        }
        // `writer.uint32(tag).method(value)`, or `writer.uint32(tag).fork()` before a packed list
        if let Some(tag) = tag(object) {
            if name == "fork" {
                if self.packed.replace(tag).is_some() {
                    self.fail("a packed list starts inside another".to_owned());
                }
                self.packed_item = false;
                return;
            }
            let Some(value) = argument(it, 0) else {
                return self.fail(format!("tag {tag} is written with no value"));
            };
            return self.written(tag, value, Kind::Scalar(name.to_owned()), false);
        }
        if matches!(object, Expression::Identifier(id) if id.name == self.writer.as_str()) {
            match name {
                "ldelim" => {
                    if let Some(tag) = self.packed.take() {
                        if !self.packed_item {
                            self.fail(format!("the packed list of tag {tag} writes no item"));
                        }
                    }
                    return;
                }
                // a tag, and not an item of a packed list of `uint32`s
                "fork" => {}
                "uint32" if matches!(argument(it, 0), Some(Expression::NumericLiteral(_))) => {}
                _ => {
                    // an item of a packed list: `writer.float(item)`
                    let Some(tag) = self.packed else {
                        return self.fail(format!("writer.{name} is called outside a field"));
                    };
                    if let Some(value) = argument(it, 0) {
                        self.packed_item = true;
                        return self.written(tag, value, Kind::Scalar(name.to_owned()), true);
                    }
                }
            }
        }
        walk::walk_call_expression(self, it);
    }
}

/// Codecs as the text of a file of the tables: for each, a line of its name, module and the
/// length of its print, the print, and a line for each field.
pub fn written(codecs: &[Codec]) -> String {
    let mut out = String::new();
    for codec in codecs {
        out.push_str(&format!(
            "codec\t{}\t{}\t{}\n{}\n",
            codec.name,
            codec.module,
            codec.print.len(),
            codec.print
        ));
        for field in &codec.fields {
            let how = HOWS
                .iter()
                .find(|(how, _)| *how == field.how)
                .map(|(_, name)| *name)
                .unwrap_or_default();
            let kind = match &field.kind {
                Kind::Scalar(method) => method.clone(),
                Kind::Message(at) => format!("@{at}"),
            };
            out.push_str(&format!(
                "field\t{}\t{}\t{how}\t{kind}\n",
                field.number,
                field.path.join(".")
            ));
        }
    }
    out
}

/// Whether a text is a name and nothing else: what is said of a codec goes into the script of
/// each bundle that has it.
#[cfg(not(target_arch = "wasm32"))]
fn a_name(text: &str) -> bool {
    !text.is_empty()
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

/// The codecs of a file `written` wrote.
#[cfg(not(target_arch = "wasm32"))]
pub fn parsed(text: &str) -> Result<Vec<Codec>, String> {
    let broken = |why: &str| format!("the codecs are not whole: {why}");
    let mut codecs: Vec<Codec> = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let (line, after) = rest.split_once('\n').ok_or_else(|| broken("a line"))?;
        let parts = line.split('\t').collect::<Vec<_>>();
        match parts.as_slice() {
            ["codec", name, module, length] => {
                let length: usize = length.parse().map_err(|_| broken("a length"))?;
                let print = after.get(..length).ok_or_else(|| broken("a print"))?;
                rest = after[length..]
                    .strip_prefix('\n')
                    .ok_or_else(|| broken("a print's end"))?;
                if !a_name(name) {
                    return Err(broken("a codec's name"));
                }
                codecs.push(Codec {
                    name: (*name).to_owned(),
                    module: (*module).to_owned(),
                    print: print.to_owned(),
                    fields: Vec::new(),
                });
            }
            ["field", number, path, how, kind] => {
                let codec = codecs
                    .last_mut()
                    .ok_or_else(|| broken("a field of nothing"))?;
                let how = HOWS
                    .iter()
                    .find(|(_, name)| name == how)
                    .map(|(how, _)| *how)
                    .ok_or_else(|| broken("how a field is written"))?;
                let kind = match kind.strip_prefix('@') {
                    Some(at) => Kind::Message(at.parse().map_err(|_| broken("a codec's place"))?),
                    None if wire(kind).is_some() => Kind::Scalar((*kind).to_owned()),
                    None => return Err(broken("what a field is written as")),
                };
                if !path.split('.').all(a_name) {
                    return Err(broken("where a field is"));
                }
                codec.fields.push(Field {
                    number: number.parse().map_err(|_| broken("a field's number"))?,
                    path: path.split('.').map(str::to_owned).collect(),
                    how,
                    kind,
                });
                rest = after;
            }
            _ => return Err(broken("a line that is neither a codec nor a field")),
        }
    }
    for codec in &codecs {
        for field in &codec.fields {
            if matches!(field.kind, Kind::Message(at) if at >= codecs.len()) {
                return Err(broken("a field of a codec there is not"));
            }
        }
    }
    Ok(codecs)
}

/// What the packed tables say of the codecs: the prints, the codecs, the shapes (`shape_of`),
/// and for each component the ways a bundle can have it.
#[derive(Default, PartialEq, Eq, Debug)]
pub struct Natives {
    pub prints: Vec<String>,
    pub codecs: Vec<Calls>,
    pub shapes: Vec<String>,
    pub components: Vec<(String, Vec<Way>)>,
}

/// A learnt codec, as a bundle is known to have it by: its print (an index into
/// `Natives::prints`), and the codecs it calls in the order it first calls each (indices into
/// `Natives::codecs`, of codecs before it).
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub struct Calls {
    pub print: usize,
    pub calls: Vec<usize>,
}

/// A way a bundle can have a component: its codec (an index into `Natives::codecs`), and the
/// shape that is (an index into `Natives::shapes`), none for a codec the core does not write
/// as (`shape_of`).
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Way {
    pub codec: usize,
    pub shape: Option<usize>,
}

impl Natives {
    /// As the file of the packed tables: each print and each shape as a line of its length and
    /// then itself, a line for each codec, of its print and those it calls, then a line for each
    /// way of a component: its codec and its shape (`-` for none).
    pub fn written(&self) -> String {
        let mut out = String::new();
        for print in &self.prints {
            out.push_str(&format!("print\t{}\n{print}\n", print.len()));
        }
        for shape in &self.shapes {
            out.push_str(&format!("shape\t{}\n{shape}\n", shape.len()));
        }
        for codec in &self.codecs {
            let calls = codec.calls.iter().map(usize::to_string).collect::<Vec<_>>();
            out.push_str(&format!("codec\t{}\t{}\n", codec.print, calls.join(",")));
        }
        for (name, ways) in &self.components {
            for way in ways {
                let shape = way.shape.map_or("-".to_owned(), |shape| shape.to_string());
                out.push_str(&format!("component\t{name}\t{}\t{shape}\n", way.codec));
            }
        }
        out
    }

    pub fn parsed(text: &str) -> Result<Self, String> {
        let broken = |why: &str| format!("the packed codecs are not whole: {why}");
        let mut natives = Self::default();
        let mut rest = text;
        while !rest.is_empty() {
            let (line, after) = rest.split_once('\n').ok_or_else(|| broken("a line"))?;
            match line.split('\t').collect::<Vec<_>>().as_slice() {
                [kind @ ("print" | "shape"), length] => {
                    let length: usize = length.parse().map_err(|_| broken("a length"))?;
                    let text = after.get(..length).ok_or_else(|| broken("a print"))?;
                    rest = after[length..]
                        .strip_prefix('\n')
                        .ok_or_else(|| broken("a print's end"))?;
                    match *kind {
                        "print" => natives.prints.push(text.to_owned()),
                        _ => natives.shapes.push(text.to_owned()),
                    }
                }
                ["codec", print, calls] => {
                    let place = |at: &str, of: usize| {
                        at.parse::<usize>()
                            .ok()
                            .filter(|&at| at < of)
                            .ok_or_else(|| broken("the place of what a codec is of"))
                    };
                    let print = place(print, natives.prints.len())?;
                    // none calls itself, or one that calls it
                    let calls = calls
                        .split(',')
                        .filter(|at| !at.is_empty())
                        .map(|at| place(at, natives.codecs.len()))
                        .collect::<Result<Vec<_>, _>>()?;
                    natives.codecs.push(Calls { print, calls });
                    rest = after;
                }
                ["component", name, codec, shape] => {
                    let place = |at: &str, of: usize| {
                        at.parse::<usize>()
                            .ok()
                            .filter(|&at| at < of)
                            .ok_or_else(|| broken("the place of what a component is of"))
                    };
                    let way = Way {
                        codec: place(codec, natives.codecs.len())?,
                        shape: match *shape {
                            "-" => None,
                            shape => Some(place(shape, natives.shapes.len())?),
                        },
                    };
                    match natives.components.last_mut() {
                        Some((last, ways)) if last == name => ways.push(way),
                        _ => natives.components.push(((*name).to_owned(), vec![way])),
                    }
                    rest = after;
                }
                _ => {
                    return Err(broken(
                        "a line that is neither a print, a shape, a codec nor a component",
                    ))
                }
            }
        }
        Ok(natives)
    }
}

/// The codecs a codec calls, itself included.
#[cfg(not(target_arch = "wasm32"))]
fn closure(codecs: &[Codec], at: usize) -> Vec<usize> {
    let mut all = vec![at];
    let mut next = 0;
    while next < all.len() {
        for field in &codecs[all[next]].fields {
            if let Kind::Message(called) = field.kind {
                if !all.contains(&called) {
                    all.push(called);
                }
            }
        }
        next += 1;
    }
    all
}

/// The shape of a codec, as the guest's core reads one (`js-guest/src/shape.rs`): its message
/// and every message it calls, `|` between, its own first; a message its fields as it writes
/// them, `,` between, each `number:property:how:type`. None for a codec that writes a map,
/// which the guest makes no shape of, or a list of numbers unpacked, which it writes packed.
#[cfg(not(target_arch = "wasm32"))]
pub fn shape_of(codecs: &[Codec], at: usize) -> Option<String> {
    let all = closure(codecs, at);
    let mut messages = Vec::new();
    for &codec in &all {
        let mut fields = Vec::new();
        for field in &codecs[codec].fields {
            let how = HOWS
                .iter()
                .find(|(how, _)| *how == field.how)
                .map(|(_, name)| *name)?;
            let numbers = |method: &str| method != "string" && method != "bytes";
            match (field.how, &field.kind) {
                (How::Map, _) => return None,
                (How::Repeated, Kind::Scalar(method)) if numbers(method) => return None,
                _ => {}
            }
            let kind = match &field.kind {
                Kind::Scalar(method) => method.clone(),
                Kind::Message(called) => {
                    format!("#{}", all.iter().position(|of| of == called)?)
                }
            };
            fields.push(format!(
                "{}:{}:{how}:{kind}",
                field.number,
                field.path.join(".")
            ));
        }
        messages.push(fields.join(","));
    }
    Some(messages.join("|"))
}

/// Of every build's codecs, the shape of each component and the codec that tells it.
#[cfg(not(target_arch = "wasm32"))]
pub fn natives(builds: &[(String, Vec<Codec>)]) -> Natives {
    let mut natives = Natives::default();
    let mut places = Places::default();
    for (_, codecs) in builds {
        for (at, codec) in codecs.iter().enumerate() {
            let Some(name) = codec.component() else {
                continue;
            };
            let Some(codec) = places.codec(&mut natives, codecs, at, &mut Vec::new()) else {
                continue;
            };
            let shape = shape_of(codecs, at)
                .map(|shape| place(&mut places.shapes, &mut natives.shapes, shape));
            let way = Way { codec, shape };
            match natives.components.iter_mut().find(|(of, _)| of == name) {
                Some((_, ways)) if ways.contains(&way) => {}
                Some((_, ways)) => ways.push(way),
                None => natives.components.push((name.to_owned(), vec![way])),
            }
        }
    }
    natives.components.sort_by(|a, b| a.0.cmp(&b.0));
    natives
}

/// Where each thing of a list is, for it to be there once.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
struct Places {
    prints: HashMap<String, usize>,
    codecs: HashMap<Calls, usize>,
    shapes: HashMap<String, usize>,
}

#[cfg(not(target_arch = "wasm32"))]
fn place<T: Clone + Eq + std::hash::Hash>(
    places: &mut HashMap<T, usize>,
    list: &mut Vec<T>,
    thing: T,
) -> usize {
    *places.entry(thing.clone()).or_insert_with(|| {
        list.push(thing);
        list.len() - 1
    })
}

#[cfg(not(target_arch = "wasm32"))]
impl Places {
    /// Where a build's codec is among the packed ones, those it calls put before it. None for
    /// one that calls itself, however far down; `within` is what it is called from.
    fn codec(
        &mut self,
        natives: &mut Natives,
        codecs: &[Codec],
        at: usize,
        within: &mut Vec<usize>,
    ) -> Option<usize> {
        if within.contains(&at) {
            return None;
        }
        within.push(at);
        let mut called: Vec<usize> = Vec::new();
        for field in &codecs[at].fields {
            match field.kind {
                Kind::Message(codec) if !called.contains(&codec) => called.push(codec),
                _ => {}
            }
        }
        let calls = called
            .into_iter()
            .map(|codec| self.codec(natives, codecs, codec, within))
            .collect::<Option<Vec<_>>>()?;
        within.pop();
        let print = place(
            &mut self.prints,
            &mut natives.prints,
            codecs[at].print.clone(),
        );
        let codec = Calls { print, calls };
        Some(place(&mut self.codecs, &mut natives.codecs, codec))
    }
}

/// The codecs of a bundle, whatever its names are.
struct Codecs<'s> {
    script: &'s Script,
    /// the functions of each generated namespace, by what the namespace is given
    namespaces: HashMap<SymbolId, Vec<usize>>,
}

impl<'s> Codecs<'s> {
    fn of(script: &'s Script) -> Self {
        let functions = &script.read.functions;
        let mut order = (0..functions.len()).collect::<Vec<_>>();
        order.sort_by_key(|&at| functions[at].start);
        let mut namespaces: HashMap<SymbolId, Vec<usize>> = HashMap::new();
        // the functions around, each with what it is given if it is a namespace
        let mut around: Vec<(u32, Option<SymbolId>)> = Vec::new();
        for at in order {
            let function = &functions[at];
            while around.last().is_some_and(|(end, _)| *end <= function.start) {
                around.pop();
            }
            if let Some((_, Some(symbol))) = around.last() {
                namespaces.entry(*symbol).or_default().push(at);
            }
            let symbol = given(script, function).and_then(|name| match name.bound {
                Bound::To(symbol) => Some(symbol),
                _ => None,
            });
            around.push((function.end, symbol));
        }
        Self { script, namespaces }
    }

    /// What `encode` is called of between two places, `name.encode(...)`, each once and in the
    /// order it first is.
    fn called(&self, start: u32, end: u32) -> Vec<SymbolId> {
        let names = &self.script.read.names;
        let from = names.partition_point(|name| name.start < start);
        let mut called = Vec::new();
        for name in names[from..].iter().take_while(|name| name.start < end) {
            match name.bound {
                Bound::To(symbol)
                    if self.script.text[name.end as usize..].starts_with(".encode(")
                        && !called.contains(&symbol) =>
                {
                    called.push(symbol);
                }
                _ => {}
            }
        }
        called
    }

    /// Whether what is called by a name is a learnt codec, and all it calls are those that calls.
    fn is(&self, symbol: SymbolId, natives: &Natives, codec: usize) -> bool {
        let Calls { print, calls } = &natives.codecs[codec];
        let functions = self.namespaces.get(&symbol);
        functions.into_iter().flatten().any(|&at| {
            if self.script.prints[at].text != natives.prints[*print] {
                return false;
            }
            let function = &self.script.read.functions[at];
            let called = self.called(function.start, function.end);
            called.len() == calls.len()
                && called
                    .iter()
                    .zip(calls)
                    .all(|(&symbol, &codec)| self.is(symbol, natives, codec))
        })
    }
}

/// The components a bundle's own SDK has codecs of, each with the shape it is in where the
/// codec it is defined with is a learnt one, and none where it is not: that of an SDK newer than
/// the tables, or one the core does not write as. One defined more than once, by a bundle with
/// more than one copy of the SDK, has a shape when each codec it is defined with is of that one.
/// (A copy of the CommonJS build calls its codecs through the modules they are in, which tells
/// nothing of them: such a definition is passed over where there is another.)
pub fn native_in<'n>(bundle: &'n Script, natives: &'n Natives) -> Vec<(&'n str, Option<&'n str>)> {
    let codecs = Codecs::of(bundle);
    let mut shapes: BTreeMap<&str, Vec<Option<usize>>> = BTreeMap::new();
    for (name, start, end) in defined(&bundle.text) {
        let shapes = shapes.entry(name).or_default();
        let ways = natives
            .components
            .binary_search_by(|(of, _)| of.as_str().cmp(name))
            .map_or(&[][..], |at| &natives.components[at].1);
        for symbol in codecs.called(start, end) {
            shapes.push(
                ways.iter()
                    .find(|way| codecs.is(symbol, natives, way.codec))
                    .and_then(|way| way.shape),
            );
        }
    }
    shapes
        .into_iter()
        .map(|(name, shapes)| {
            let shape = match shapes.first() {
                Some(Some(shape)) if shapes.iter().all(|other| *other == Some(*shape)) => {
                    Some(natives.shapes[*shape].as_str())
                }
                _ => None,
            };
            (name, shape)
        })
        .collect()
}

/// The protobuf messages a script names as components', `protocolBuffer: "PBThing"`: each with
/// where what defines it is, from its start to that name. That is empty where the name is in no
/// definition, as in the data of a composite.
fn defined(text: &str) -> impl Iterator<Item = (&str, u32, u32)> {
    const SAYS: &str = "protocolBuffer";
    text.match_indices(SAYS).filter_map(|(at, _)| {
        let rest = text[at + SAYS.len()..].trim_start_matches(['"', '\'']);
        let rest = rest.trim_start().strip_prefix(':')?.trim_start();
        let quote = rest.chars().next().filter(|c| "\"'`".contains(*c))?;
        let (name, _) = rest[1..].split_once(quote)?;
        let plain = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let start = definition(text, at).unwrap_or(at);
        (!name.is_empty() && name.chars().all(plain)).then_some((name, start as u32, at as u32))
    })
}

/// Where the definition starts that a component's message is named in, as the SDK's generated
/// code has it: `{ COMPONENT_ID: 1, serialize() { ... }, ..., jsonSchema: { ..., <at> } }`.
fn definition(text: &str, at: usize) -> Option<usize> {
    let mut closed = 0;
    let mut opened = 0;
    for (place, byte) in text.as_bytes()[..at].iter().enumerate().rev() {
        match byte {
            b'}' => closed += 1,
            b'{' if closed > 0 => closed -= 1,
            b'{' => {
                opened += 1;
                if opened == 2 {
                    let inside = text[place + 1..].trim_start();
                    return inside.starts_with("COMPONENT_ID").then_some(place);
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A build with its names kept, of two codecs as the SDK's generated code has them: a
    /// component with a nested message, a oneof, a packed list and a repeated text.
    const REFERENCE: &str = r#"var import_minimal = require("x");
// node_modules/@dcl/ecs/dist/components/generated/pb/decentraland/common/vectors.gen.js
var Vector3;
(function(Vector32) {
  function encode(message, writer = import_minimal.default.Writer.create()) {
    return message.x !== 0 && writer.uint32(13).float(message.x), message.y !== 0 && writer.uint32(21).float(message.y), writer;
  }
  Vector32.encode = encode;
})(Vector3 || (Vector3 = {}));
// node_modules/@dcl/ecs/dist/components/generated/pb/decentraland/sdk/components/thing.gen.js
var PBThing;
(function(PBThing2) {
  function encode(message, writer = import_minimal.default.Writer.create()) {
    switch (message.position !== void 0 && Vector3.encode(message.position, writer.uint32(10).fork()).ldelim(), message.label !== "" && writer.uint32(18).string(message.label), message.shape?.$case) {
      case "size":
        writer.uint32(29).float(message.shape.size);
        break;
      case "at":
        Vector3.encode(message.shape.at, writer.uint32(34).fork()).ldelim();
        break;
    }
    writer.uint32(42).fork();
    for (let v of message.weights)
      writer.float(v);
    writer.ldelim();
    writer.uint32(74).fork();
    for (let v of message.layers)
      writer.uint32(v);
    writer.ldelim();
    for (let v of message.tags)
      writer.uint32(50).string(v);
    if (message.data.length !== 0) {
      writer.uint32(58).bytes(message.data);
    }
    message.only?.$case === "one" && writer.uint32(64).bool(message.only.one);
    return writer;
  }
  PBThing2.encode = encode;
})(PBThing || (PBThing = {}));
"#;

    fn field(number: u32, path: &str, how: How, kind: Kind) -> Field {
        Field {
            number,
            path: path.split('.').map(str::to_owned).collect(),
            how,
            kind,
        }
    }

    fn scalar(method: &str) -> Kind {
        Kind::Scalar(method.to_owned())
    }

    #[test]
    fn what_a_codec_writes_is_read_off_its_encode() {
        let reference = Script::of(REFERENCE.to_owned(), "the reference").unwrap();
        let learnt = learnt(&reference).unwrap();
        let names = learnt
            .iter()
            .map(|codec| codec.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, ["Vector3", "PBThing"]);
        assert_eq!(learnt[0].component(), None);
        assert_eq!(learnt[1].component(), Some("PBThing"));
        assert_eq!(
            learnt[0].fields,
            [
                field(1, "x", How::Default, scalar("float")),
                field(2, "y", How::Default, scalar("float")),
            ]
        );
        assert_eq!(
            learnt[1].fields,
            [
                field(1, "position", How::Present, Kind::Message(0)),
                field(2, "label", How::Default, scalar("string")),
                field(3, "shape.size", How::Oneof, scalar("float")),
                field(4, "shape.at", How::Oneof, Kind::Message(0)),
                field(5, "weights", How::Packed, scalar("float")),
                field(9, "layers", How::Packed, scalar("uint32")),
                field(6, "tags", How::Repeated, scalar("string")),
                field(7, "data", How::Default, scalar("bytes")),
                field(8, "only.one", How::Oneof, scalar("bool")),
            ]
        );
        // and as the file of a table
        assert_eq!(parsed(&written(&learnt)).unwrap(), learnt);
    }

    #[test]
    fn a_component_is_the_message_its_file_is_named_after() {
        let codec = |name: &str, file: &str| Codec {
            name: name.to_owned(),
            module: format!("@dcl/ecs{COMPONENTS_AT}{file}"),
            print: String::new(),
            fields: Vec::new(),
        };
        let is = |name: &str, file: &str| codec(name, file).component().is_some();
        assert!(is("PBMeshRenderer", "mesh_renderer.gen.js"));
        assert!(!is("PBMeshRenderer_BoxMesh", "mesh_renderer.gen.js"));
        assert!(!is("PBAnimationState", "animator.gen.js"));
    }

    #[test]
    fn a_table_with_more_than_names_in_it_is_refused() {
        let table = written(&learnt(&script(REFERENCE)).unwrap());
        assert!(parsed(&table).is_ok());
        for (is, not) in [
            ("\tlabel\t", "\tla\"bel\t"),
            ("\tshape.size\t", "\tshape.\t"),
            ("\tdefault\tstring\n", "\tdefault\tstring\"\n"),
            ("codec\tPBThing\t", "codec\tPB\\Thing\t"),
        ] {
            assert!(table.contains(is), "{is}");
            assert!(parsed(&table.replace(is, not)).is_err(), "{not}");
        }
    }

    #[test]
    fn a_packed_list_that_writes_no_item_is_not_learnt() {
        let reference = REFERENCE.replace(
            "    for (let v of message.weights)\n      writer.float(v);\n",
            "",
        );
        let reference = Script::of(reference, "the reference").unwrap();
        assert!(learnt(&reference).unwrap_err().contains("writes no item"));
    }

    #[test]
    fn a_codec_that_writes_a_field_untested_is_not_learnt() {
        let reference = REFERENCE.replace("message.x !== 0 && ", "");
        let reference = Script::of(reference, "the reference").unwrap();
        assert!(learnt(&reference).unwrap_err().contains("field 1"));
    }

    /// A message's codec as the SDK's generated code has it, in the file of a component.
    fn codec(file: &str, name: &str, writes: &str) -> String {
        format!(
            "// node_modules/@dcl/ecs{COMPONENTS_AT}{file}.gen.js\nvar {name};\n(function({name}2) {{\n  function encode(message, writer = w.Writer.create()) {{\n    {writes}\n    return writer;\n  }}\n  {name}2.encode = encode;\n}})({name} || ({name} = {{}}));\n"
        )
    }

    fn definition(name: &str) -> String {
        format!(
            "var {name}Schema = {{ COMPONENT_ID: 1, serialize(value, builder) {{ const writer = {name}.encode(value); }}, jsonSchema: {{ protocolBuffer: \"{name}\" }} }};\n"
        )
    }

    const BOX: &str = "message.side !== 0 && writer.uint32(13).float(message.side);";
    const TEXTS: &str = "for (const v of message.urns) writer.uint32(10).string(v);";

    /// An SDK of two components, the one with two nested messages.
    fn sdk(the_box: &str, plane: &str, equipped: &str) -> String {
        let meshes = "message.box !== void 0 && PBMeshRenderer_BoxMesh.encode(message.box, writer.uint32(10).fork()).ldelim(); message.plane !== void 0 && PBMeshRenderer_PlaneMesh.encode(message.plane, writer.uint32(18).fork()).ldelim();";
        [
            "var w = require(\"x\");\n".to_owned(),
            codec("mesh_renderer", "PBMeshRenderer_BoxMesh", the_box),
            codec("mesh_renderer", "PBMeshRenderer_PlaneMesh", plane),
            codec("mesh_renderer", "PBMeshRenderer", meshes),
            definition("PBMeshRenderer"),
            codec("avatar_equipped_data", "PBAvatarEquippedData", equipped),
            definition("PBAvatarEquippedData"),
        ]
        .concat()
    }

    fn script(text: &str) -> Script {
        Script::of(text.to_owned(), "the script").unwrap()
    }

    fn natives_of(sdks: &[&str]) -> Natives {
        let builds = sdks
            .iter()
            .map(|sdk| (String::new(), learnt(&script(sdk)).unwrap()))
            .collect::<Vec<_>>();
        let natives = natives(&builds);
        assert_eq!(Natives::parsed(&natives.written()).unwrap(), natives);
        natives
    }

    /// The shapes a bundle's two components are found in.
    fn found(bundle: &str, natives: &Natives) -> [Option<String>; 2] {
        let bundle = script(bundle);
        let native = native_in(&bundle, natives);
        let names = native.iter().map(|(name, _)| *name).collect::<Vec<_>>();
        assert_eq!(names, ["PBAvatarEquippedData", "PBMeshRenderer"]);
        [0, 1].map(|at| native[at].1.map(str::to_owned))
    }

    const EQUIPPED: &str = "1:urns:repeated:string";
    const MESHES: &str =
        "1:box:present:#1,2:plane:present:#2|1:side:default:float|1:side:default:float";

    #[test]
    fn a_component_is_in_the_shape_of_the_codec_it_is_defined_with() {
        let older = TEXTS.replace("10", "26");
        let [new, old] = [sdk(BOX, BOX, TEXTS), sdk(BOX, BOX, &older)];
        let natives = natives_of(&[&new, &old]);
        let meshes = Some(MESHES.to_owned());
        assert_eq!(
            found(&new, &natives),
            [Some(EQUIPPED.to_owned()), meshes.clone()]
        );
        assert_eq!(
            found(&old, &natives),
            [Some("3:urns:repeated:string".to_owned()), meshes]
        );
    }

    #[test]
    fn a_nested_codec_no_table_has_is_not_taken_for_another_that_is_called() {
        // both meshes are written alike, and have one print
        let natives = natives_of(&[&sdk(BOX, BOX, TEXTS)]);
        let more = format!("{BOX} message.more !== 0 && writer.uint32(21).float(message.more);");
        let equipped = Some(EQUIPPED.to_owned());
        for newer in [sdk(BOX, &more, TEXTS), sdk(&more, BOX, TEXTS)] {
            assert_eq!(found(&newer, &natives), [equipped.clone(), None]);
            // and is a shape of its own once it is learnt, the other way known as well
            let learnt = natives_of(&[&sdk(BOX, BOX, TEXTS), &newer]);
            let [_, meshes] = found(&newer, &learnt);
            assert!(meshes.is_some_and(|shape| shape != MESHES));
        }
    }

    #[test]
    fn a_component_is_not_taken_for_another_written_alike() {
        // the print of the component's older codec is there, as another component's
        let natives = natives_of(&[&sdk(BOX, BOX, TEXTS)]);
        let newer = sdk(BOX, BOX, &TEXTS.replace("10", "26"))
            + &codec("other", "PBOther", TEXTS)
            + &definition("PBOther");
        let newer = script(&newer);
        assert_eq!(
            native_in(&newer, &natives),
            [
                ("PBAvatarEquippedData", None),
                ("PBMeshRenderer", Some(MESHES)),
                ("PBOther", None)
            ]
        );
    }

    #[test]
    fn a_component_named_in_a_composite_is_not_defined_there() {
        let sdk = sdk(BOX, BOX, TEXTS);
        let natives = natives_of(&[&sdk]);
        let data = "var composite = { components: [{ name: \"core::X\", jsonSchema: { properties: {}, protocolBuffer: \"PBMeshRenderer\" }, data: {} }] };\n";
        // before what defines it and after, with the code of another between
        for bundle in [
            sdk.replace(
                &definition("PBMeshRenderer"),
                &(data.to_owned() + &definition("PBMeshRenderer")),
            ),
            sdk.clone() + data,
        ] {
            assert_eq!(
                found(&bundle, &natives),
                [Some(EQUIPPED.to_owned()), Some(MESHES.to_owned())]
            );
        }
    }

    #[test]
    fn a_component_of_two_copies_is_in_a_shape_both_have() {
        let one = sdk(BOX, BOX, TEXTS);
        let older = sdk(BOX, BOX, &TEXTS.replace("10", "26"));
        let natives = natives_of(&[&one, &older]);
        let copy = |sdk: &str| {
            let names = ["PBMeshRenderer", "PBAvatarEquippedData"];
            names.iter().fold(sdk.to_owned(), |sdk, name| {
                sdk.replace(name, &format!("Second{name}"))
                    .replace(&format!("\"Second{name}\""), &format!("\"{name}\""))
            })
        };
        let meshes = Some(MESHES.to_owned());
        assert_eq!(
            found(&(one.clone() + &copy(&one)), &natives),
            [Some(EQUIPPED.to_owned()), meshes.clone()]
        );
        assert_eq!(
            found(&(one.clone() + &copy(&older)), &natives),
            [None, meshes.clone()]
        );
        // a copy that calls its codecs through their modules tells nothing
        let common = definition("PBAvatarEquippedData")
            .replace("= PBAvatar", "= module_1.PBAvatar")
            .replace("var PB", "var Common");
        assert_eq!(
            found(&(one + &common), &natives),
            [Some(EQUIPPED.to_owned()), meshes]
        );
    }

    #[test]
    fn a_nested_codec_is_part_of_the_shape() {
        let reference = Script::of(REFERENCE.to_owned(), "the reference").unwrap();
        let learnt = learnt(&reference).unwrap();
        assert_eq!(
            shape_of(&learnt, 1).unwrap(),
            "1:position:present:#1,2:label:default:string,3:shape.size:oneof:float,4:shape.at:oneof:#1,5:weights:packed:float,9:layers:packed:uint32,6:tags:repeated:string,7:data:default:bytes,8:only.one:oneof:bool|1:x:default:float,2:y:default:float"
        );
    }

    #[test]
    fn a_component_with_a_codec_of_no_shape_is_left_to_it() {
        // a list of numbers unpacked, which the core does not write
        let unpacked = "for (const v of message.urns) writer.uint32(13).float(v);";
        let unpacked = sdk(BOX, BOX, unpacked);
        let natives = natives_of(&[&sdk(BOX, BOX, TEXTS), &unpacked]);
        assert_eq!(found(&unpacked, &natives), [None, Some(MESHES.to_owned())]);
    }

    #[test]
    fn a_component_no_table_has_is_left_to_the_bundle() {
        // named in each way a minifier writes it, and a name that is no component's
        let bundle = r#"var a={protocolBuffer:"PBAvatarEquippedData"},b={protocolBuffer:`PBNewer`},c={"protocolBuffer": 'PBNewest'},d=e.protocolBuffer,f="PBOther";"#;
        assert_eq!(
            native_in(&script(bundle), &natives_of(&[&sdk(BOX, BOX, TEXTS)])),
            [
                ("PBAvatarEquippedData", None),
                ("PBNewer", None),
                ("PBNewest", None)
            ]
        );
    }

    #[test]
    fn a_list_of_numbers_written_unpacked_has_no_shape() {
        let list = |kind: &str| Codec {
            name: "PBList".to_owned(),
            module: String::new(),
            print: String::new(),
            fields: vec![field(1, "items", How::Repeated, scalar(kind))],
        };
        assert!(shape_of(&[list("float")], 0).is_none());
        assert!(shape_of(&[list("string")], 0).is_some());
    }
}
