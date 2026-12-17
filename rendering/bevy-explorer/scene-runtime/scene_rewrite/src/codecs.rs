//! The SDK's protobuf codecs: the shape each of a bundle's components is in, for the guest's
//! native core to write and read it as the bundle's own SDK does.
//!
//! The core writes a component's value with a descriptor, reading each field off the value by
//! its name, and makes values from bytes with one. A bundle's SDK has its own generated codecs,
//! of the protocol it was built from. Where that protocol and the engine's give a name another
//! number, type or presence, or one has a field the other has not, the engine's descriptor
//! writes the scene's value as other bytes than the bundle would. So the core is given the
//! bundle's own shape of each component (`js-guest/src/shape.rs`), and writes the bytes the
//! bundle sends without it.
//!
//! A shape is read off the bundle itself (`shapes`). The SDK's generated code defines each
//! component with a call of its codec's `encode`, and that writes the fields one by one: for
//! each, its number, where on the value it is, when it is written and as what (`fields_of`).
//! No build changes the calls and the properties that say so, whatever it calls the rest.

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
};

use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{walk, Visit},
    parser::{ParseOptions, Parser},
    span::SourceType,
    syntax::symbol::SymbolId,
};

use crate::{
    grammar::{self, How},
    read::{Bound, Form, Found, Name},
    seams::Script,
};

/// What a field is written as.
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Kind {
    /// a scalar, by the writer's method (`float`, `int32`, `string` ...)
    Scalar(String),
    /// a message, by which of the codecs read writes it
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

/// What an `encode` writes: `text` is the function, `offset` where it is in the script, and
/// `codec_at` which codec a name written at a place of the script is.
fn fields_of(
    text: &str,
    offset: u32,
    codec_at: &dyn Fn(u32) -> Option<usize>,
) -> Result<Vec<Field>, String> {
    let allocator = Allocator::default();
    // as an expression, and a method as the function it is
    let start = if text.starts_with('(') {
        "(function"
    } else {
        "("
    };
    let whole = format!("{start}{text})");
    let offset = i64::from(offset) - start.len() as i64;
    let parsed = Parser::new(&allocator, &whole, SourceType::cjs())
        .with_options(ParseOptions {
            preserve_parens: false,
            ..ParseOptions::default()
        })
        .parse();
    if !parsed.diagnostics.is_empty() {
        return Err("it does not parse on its own".to_owned());
    }
    let [Statement::ExpressionStatement(statement)] = parsed.program.body.as_slice() else {
        return Err("it is not a function".to_owned());
    };
    let Expression::FunctionExpression(function) = &statement.expression else {
        return Err("it is not a function".to_owned());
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
    // each field starts with a tag written out, and each tag is to be of a field that was read
    let tags = text.match_indices(".uint32(").filter(|(at, call)| {
        let given = text[at + call.len()..].trim_start();
        given.starts_with(|c: char| c.is_ascii_digit())
    });
    if tags.count() != walker.fields.len() {
        return Err("it writes a field in a way that is not known".to_owned());
    }
    Ok(walker.fields)
}

struct Fields<'c> {
    message: String,
    writer: String,
    offset: i64,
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

/// A text written out, in whichever quotes.
fn words(expression: &Expression<'_>) -> Option<String> {
    match expression {
        Expression::StringLiteral(text) => text.value.as_str().map(str::to_owned),
        Expression::TemplateLiteral(text) => match (text.quasis.as_slice(), text.expressions.len())
        {
            ([all], 0) => all.value.cooked.as_ref()?.as_str().map(str::to_owned),
            _ => None,
        },
        _ => None,
    }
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
        let (on, member) = match (words(&binary.left), words(&binary.right)) {
            (None, Some(member)) => (&binary.left, member),
            (Some(member), None) => (&binary.right, member),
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
            let Some(member) = case.test.as_ref().and_then(words) else {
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
        // `Codec.encode(value, writer.uint32(tag).fork())`
        if name == "encode" {
            if let (Expression::Identifier(codec), Some(value), Some(tag)) =
                (object, argument(it, 0), argument(it, 1).and_then(forked))
            {
                let Some(at) = (self.codec_at)((self.offset + i64::from(codec.span.start)) as u32)
                else {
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

/// The shape of what the first of some codecs writes, as the guest's core reads one
/// (`js-guest/src/shape.rs`): each codec's message, `|` between, its own first; a message its
/// fields as it writes them, `,` between, each `number:property:how:type`. It is an error
/// where the core could not write it: a list of numbers one by one, which it writes packed, or
/// a message inside itself.
fn shape_of(codecs: &[Vec<Field>]) -> Result<String, String> {
    if within_itself(codecs, 0, &mut vec![Walked::Not; codecs.len()]) {
        return Err("it writes a message inside itself".to_owned());
    }
    let mut messages = Vec::new();
    for fields in codecs {
        let mut said = Vec::new();
        for field in fields {
            let kind = match &field.kind {
                Kind::Scalar(method) => grammar::Kind::Scalar(method),
                Kind::Message(at) => grammar::Kind::Message(*at),
            };
            // a list is packed when it is of numbers, and only then, as the guest has it
            match (field.how, kind.packs()) {
                (How::Repeated, true) => {
                    return Err(format!(
                        "field {} is a list of numbers, not packed",
                        field.number
                    ))
                }
                (How::Packed, false) => {
                    return Err(format!(
                        "field {} is a list of text or messages, packed",
                        field.number
                    ))
                }
                _ => {}
            }
            // a member of a oneof is after its name, and nothing else is after anything
            let property = match &field.path[..] {
                [member] if field.how != How::Oneof => grammar::Property {
                    union: None,
                    member,
                },
                [union, member] if field.how == How::Oneof => grammar::Property {
                    union: Some(union),
                    member,
                },
                _ => {
                    return Err(format!(
                        "field {} is not a property of the message or a member of its oneof",
                        field.number
                    ))
                }
            };
            let field = grammar::Field {
                number: field.number,
                property,
                how: field.how,
                kind,
            };
            said.push(field.to_string());
        }
        messages.push(said.join(&grammar::FIELDS.to_string()));
    }
    Ok(messages.join(&grammar::MESSAGES.to_string()))
}

/// Where the walk of `within_itself` has been.
#[derive(Clone, Copy, PartialEq)]
enum Walked {
    Not,
    /// a codec the one walked is called from, however far up
    Around,
    /// a codec with nothing inside itself under it
    Through,
}

/// Whether a codec calls itself, however far down. Each codec is walked through once, however
/// many call it.
fn within_itself(codecs: &[Vec<Field>], at: usize, walked: &mut Vec<Walked>) -> bool {
    match walked[at] {
        Walked::Around => return true,
        Walked::Through => return false,
        Walked::Not => walked[at] = Walked::Around,
    }
    let calls = codecs[at].iter().filter_map(|field| match field.kind {
        Kind::Message(called) => Some(called),
        Kind::Scalar(_) => None,
    });
    let within = calls
        .into_iter()
        .any(|called| within_itself(codecs, called, walked));
    if !within {
        walked[at] = Walked::Through;
    }
    within
}

/// A generated namespace: where it is, and the functions in it.
struct Namespace {
    start: u32,
    end: u32,
    functions: Vec<usize>,
}

/// The codecs of a bundle, by the name each is called by.
struct Codecs<'s> {
    script: &'s Script,
    /// the generated namespaces, by what each is given
    namespaces: HashMap<SymbolId, Vec<Namespace>>,
    /// the encoders written out where a codec is made (`written_out`)
    written_out: HashMap<SymbolId, &'s Found>,
}

fn in_a_name(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// The names of the codec a function is the `encode` of, where it is written out as that: in a
/// codec that is an object, as SDKs before 7.1.12 have them (`PBName = { encode(message, writer)
/// {`), or given to one, as terser leaves a namespace
/// (`(a = PBName || (PBName = {})).encode = function (message, writer) {`).
fn written_out<'s>(script: &'s Script, function: &Found) -> &'s [Name] {
    let names = &script.read.names;
    let before = script.text[..function.start as usize].trim_end();
    let of = if let Some(given) = before.strip_suffix('=') {
        given.trim_end().strip_suffix(".encode")
    } else {
        let object = before.strip_suffix("encode").map(str::trim_end);
        let object = object.and_then(|text| text.strip_suffix('{'));
        object.and_then(|text| text.trim_end().strip_suffix('='))
    };
    let Some(of) = of.map(str::trim_end) else {
        return &[];
    };
    // the name before it, or the names in the brackets before it
    let mut open = 0;
    let start = of.char_indices().rev().find(|(_, c)| match c {
        ')' => {
            open += 1;
            false
        }
        '(' => {
            open -= 1;
            open <= 0
        }
        c => open == 0 && !in_a_name(*c),
    });
    let start = start.map_or(0, |(at, _)| at) as u32;
    let end = of.len() as u32;
    let from = names.partition_point(|name| name.start < start);
    let to = names.partition_point(|name| name.start < end);
    &names[from..to]
}

impl<'s> Codecs<'s> {
    fn of(script: &'s Script) -> Self {
        let functions = &script.read.functions;
        let mut order = (0..functions.len()).collect::<Vec<_>>();
        order.sort_by_key(|&at| functions[at].start);
        let mut namespaces: HashMap<SymbolId, Vec<Namespace>> = HashMap::new();
        let mut encoders = HashMap::new();
        // the functions around, each with what it is given if it is a namespace
        let mut around: Vec<(u32, Option<SymbolId>)> = Vec::new();
        for at in order {
            let function = &functions[at];
            while around.last().is_some_and(|(end, _)| *end <= function.start) {
                around.pop();
            }
            if let Some((_, Some(symbol))) = around.last() {
                let namespace = namespaces.get_mut(symbol).and_then(|all| all.last_mut());
                if let Some(namespace) = namespace {
                    namespace.functions.push(at);
                }
            }
            let symbol = given(script, function).and_then(|name| match name.bound {
                Bound::To(symbol) => Some(symbol),
                _ => None,
            });
            if let Some(symbol) = symbol {
                namespaces.entry(symbol).or_default().push(Namespace {
                    start: function.start,
                    end: function.end,
                    functions: Vec::new(),
                });
            }
            around.push((function.end, symbol));
            if function.form == Form::Expression {
                for name in written_out(script, function) {
                    if let Bound::To(symbol) = name.bound {
                        encoders.insert(symbol, function);
                    }
                }
            }
        }
        Self {
            script,
            namespaces,
            written_out: encoders,
        }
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

    /// The function that is a codec's `encode`. The SDK's generated code has it in a namespace,
    /// `PBName.encode = encode;`, where esbuild leaves it.
    fn encoder(&self, symbol: SymbolId) -> Option<&'s Found> {
        self.in_a_namespace(symbol)
            .or_else(|| self.written_out.get(&symbol).copied())
    }

    fn in_a_namespace(&self, symbol: SymbolId) -> Option<&'s Found> {
        const IS: &str = ".encode";
        self.namespaces.get(&symbol)?.iter().find_map(|namespace| {
            let text = &self.script.text[namespace.start as usize..namespace.end as usize];
            let name = text.match_indices(IS).find_map(|(at, _)| {
                let given = text[at + IS.len()..].trim_start().strip_prefix('=')?;
                let given = given.trim_start();
                let end = given.find(|c| !in_a_name(c)).unwrap_or(given.len());
                (end > 0).then_some(&given[..end])
            })?;
            let functions = &self.script.read.functions;
            let mut inside = namespace.functions.iter().map(|&at| &functions[at]);
            inside.find(|function| {
                function.form == Form::Declaration && function.name.as_deref() == Some(name)
            })
        })
    }

    /// The shape of what a codec writes.
    fn shape(&self, codec: SymbolId) -> Result<String, String> {
        let names = &self.script.read.names;
        // the codecs it calls, itself the first, and what each writes
        let order = RefCell::new(vec![codec]);
        let mut codecs = Vec::new();
        loop {
            let Some(symbol) = order.borrow().get(codecs.len()).copied() else {
                break;
            };
            let function = self
                .encoder(symbol)
                .ok_or("it calls an encoder that is not found")?;
            codecs.push(fields_of(
                &self.script.text[function.start as usize..function.end as usize],
                function.start,
                &|place| {
                    let at = names.partition_point(|name| name.start < place);
                    let name = names.get(at).filter(|name| name.start == place)?;
                    let Bound::To(symbol) = name.bound else {
                        return None;
                    };
                    let mut order = order.borrow_mut();
                    let known = order.iter().position(|of| *of == symbol);
                    Some(known.unwrap_or_else(|| {
                        order.push(symbol);
                        order.len() - 1
                    }))
                },
            )?);
        }
        shape_of(&codecs)
    }
}

/// The shapes a bundle's own SDK has the components in that it defines.
#[derive(Default)]
pub struct Shapes<'s> {
    /// by the component's message: more than one where the bundle has copies of the SDK that
    /// differ on it
    pub read: BTreeMap<&'s str, Vec<String>>,
    /// why one cannot be told, if one cannot: what defines a component does not name its
    /// message, or its codec is not as the SDK's generated code has one
    pub unread: Option<String>,
}

/// The shape of each component of a bundle. (A copy of the SDK's CommonJS build calls its codecs
/// through the modules they are in, which tells nothing of them: such a definition is passed
/// over where there is another.)
pub fn shapes(bundle: &Script) -> Shapes<'_> {
    let codecs = Codecs::of(bundle);
    let mut shapes = Shapes::default();
    for (name, start, end) in defined(&bundle.text) {
        let Some(name) = name else {
            let why = "a component does not say by name what it is";
            shapes.unread.get_or_insert_with(|| why.to_owned());
            continue;
        };
        let known = shapes.read.entry(name).or_default();
        for codec in codecs.called(start, end) {
            match codecs.shape(codec) {
                Ok(shape) if known.contains(&shape) => {}
                Ok(shape) => known.push(shape),
                Err(why) => {
                    shapes
                        .unread
                        .get_or_insert_with(|| format!("{name}: {why}"));
                }
            }
        }
    }
    if let Some((name, _)) = shapes.read.iter().find(|(_, shapes)| shapes.is_empty()) {
        let why = || format!("{name}: its encoder is not found");
        shapes.unread.get_or_insert_with(why);
    }
    shapes
}

/// The components a script defines, as the SDK's generated code does:
/// `{ COMPONENT_ID: 1, serialize() { ... }, ..., jsonSchema: { ..., protocolBuffer: "PBThing" } }`.
/// Each with its message's name, where that is written out, and where the definition is, from
/// its start to that name. (A composite's data names messages too, and defines none.)
pub(crate) fn defined(text: &str) -> impl Iterator<Item = (Option<&str>, u32, u32)> {
    const SAYS: &str = "protocolBuffer";
    text.match_indices(SAYS).filter_map(|(at, _)| {
        let rest = text[at + SAYS.len()..].trim_start_matches(['"', '\'']);
        let rest = rest.trim_start().strip_prefix(':')?.trim_start();
        let start = definition(text, at)?;
        let name = rest
            .chars()
            .next()
            .filter(|c| "\"'`".contains(*c))
            .and_then(|quote| rest[1..].split_once(quote))
            .map(|(name, _)| name)
            .filter(|name| {
                let plain = |c: char| c.is_ascii_alphanumeric() || c == '_';
                !name.is_empty() && name.chars().all(plain)
            });
        Some((name, start as u32, at as u32))
    })
}

/// Where the definition of a component starts that names its message at a place.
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
                    let inside = text[place + 1..]
                        .trim_start()
                        .trim_start_matches(['"', '\'']);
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

    /// The shapes of a bundle, or why one cannot be told.
    fn shapes(bundle: &Script) -> Result<BTreeMap<&str, Vec<String>>, String> {
        let shapes = super::shapes(bundle);
        shapes.unread.map_or(Ok(shapes.read), Err)
    }

    fn script(text: &str) -> Script {
        Script::of(text.to_owned(), "the script").unwrap()
    }

    /// A message's codec as the SDK's generated code has it, its decoder with it.
    fn codec(name: &str, writes: &str) -> String {
        format!(
            "var {name};\n(function({name}2) {{\n  function encode(message, writer = w.Writer.create()) {{\n    {writes}\n    return writer;\n  }}\n  {name}2.encode = encode;\n  function decode(input, length) {{\n    const reader = input instanceof w.Reader ? input : w.Reader.create(input);\n    return reader;\n  }}\n  {name}2.decode = decode;\n}})({name} || ({name} = {{}}));\n"
        )
    }

    fn definition(name: &str) -> String {
        format!(
            "var {name}Schema = {{ COMPONENT_ID: 1, serialize(value, builder) {{ const writer = {name}.encode(value); }}, jsonSchema: {{ protocolBuffer: \"{name}\" }} }};\n"
        )
    }

    const BOX: &str = "message.side !== 0 && writer.uint32(13).float(message.side);";
    const TEXTS: &str = "for (const v of message.urns) writer.uint32(10).string(v);";
    const EQUIPPED: &str = "1:urns:repeated:string";
    const MESHES: &str =
        "1:box:present:#1,2:plane:present:#2|1:side:default:float|1:side:default:float";

    /// An SDK of two components, the one with two nested messages.
    fn sdk(the_box: &str, plane: &str, equipped: &str) -> String {
        let meshes = "message.box !== void 0 && PBMeshRenderer_BoxMesh.encode(message.box, writer.uint32(10).fork()).ldelim(); message.plane !== void 0 && PBMeshRenderer_PlaneMesh.encode(message.plane, writer.uint32(18).fork()).ldelim();";
        [
            "var w = require(\"x\");\n".to_owned(),
            codec("PBMeshRenderer_BoxMesh", the_box),
            codec("PBMeshRenderer_PlaneMesh", plane),
            codec("PBMeshRenderer", meshes),
            definition("PBMeshRenderer"),
            codec("PBAvatarEquippedData", equipped),
            definition("PBAvatarEquippedData"),
        ]
        .concat()
    }

    /// The shapes of a bundle's two components.
    fn found(bundle: &str) -> Result<[String; 2], String> {
        let bundle = script(bundle);
        let shapes = shapes(&bundle)?;
        let names = shapes.keys().copied().collect::<Vec<_>>();
        assert_eq!(names, ["PBAvatarEquippedData", "PBMeshRenderer"]);
        Ok(["PBAvatarEquippedData", "PBMeshRenderer"].map(|name| shapes[name].join(" and ")))
    }

    /// The shape of a component whose codec does that.
    fn shape(writes: &str) -> Result<String, String> {
        let vector = "message.x !== 0 && writer.uint32(13).float(message.x), message.y !== 0 && writer.uint32(21).float(message.y);";
        let bundle = codec("Vector3", vector) + &codec("PBThing", writes) + &definition("PBThing");
        let bundle = script(&bundle);
        shapes(&bundle).map(|shapes| shapes["PBThing"].join(" and "))
    }

    #[test]
    fn what_a_codec_writes_is_read_off_its_encode() {
        let writes = r#"switch (message.position !== void 0 && Vector3.encode(message.position, writer.uint32(10).fork()).ldelim(), message.label !== "" && writer.uint32(18).string(message.label), message.shape?.$case) {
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
    message.only?.$case === "one" && writer.uint32(64).bool(message.only.one);"#;
        assert_eq!(
            shape(writes).unwrap(),
            "1:position:present:#1,2:label:default:string,3:shape.size:oneof:float,4:shape.at:oneof:#1,5:weights:packed:float,9:layers:packed:uint32,6:tags:repeated:string,7:data:default:bytes,8:only.one:oneof:bool|1:x:default:float,2:y:default:float"
        );
    }

    #[test]
    fn a_codec_that_is_not_as_the_sdk_generates_one_is_not_read() {
        for (writes, why) in [
            ("writer.uint32(13).float(message.x);", "field 1 is written without a test"),
            ("writer.uint32(42).fork(); for (let v of message.a); writer.ldelim();", "writes no item"),
            ("for (let v of message.a) writer.uint32(13).float(v);", "field 1 is a list of numbers"),
            ("if (message.a !== 0) { write(message, writer.uint32(13)); }", ""),
            (
                "message.a !== void 0 && PBThing.encode(message.a, writer.uint32(10).fork()).ldelim();",
                "a message inside itself",
            ),
            (
                "message.a !== void 0 && other.encode(message.a, writer.uint32(10).fork()).ldelim();",
                "other is not a codec",
            ),
            (
                "message.a.b.c !== 0 && writer.uint32(13).float(message.a.b.c);",
                "is not a property of the message or a member of its oneof",
            ),
            (
                "message.a.b !== 0 && writer.uint32(13).float(message.a.b);",
                "is not a property of the message or a member of its oneof",
            ),
            (
                "writer.uint32(10).fork(); for (let v of message.a) writer.string(v); writer.ldelim();",
                "field 1 is a list of text or messages, packed",
            ),
        ] {
            let said = shape(writes).unwrap_err();
            assert!(said.starts_with("PBThing: ") && said.contains(why), "{said}");
        }
    }

    // codecs that each call the next twice, a walk of every way down would take 2^60 steps
    #[test]
    fn a_codec_called_many_ways_is_walked_once() {
        let calls = |next: usize| Field {
            number: 1,
            path: vec!["a".to_owned()],
            how: How::Present,
            kind: Kind::Message(next),
        };
        let mut codecs = (1..60)
            .map(|next| vec![calls(next), calls(next)])
            .collect::<Vec<_>>();
        codecs.push(Vec::new());
        let walk =
            |codecs: &[Vec<Field>]| within_itself(codecs, 0, &mut vec![Walked::Not; codecs.len()]);
        assert!(!walk(&codecs));
        codecs[59].push(calls(30));
        assert!(walk(&codecs));
    }

    #[test]
    fn a_component_is_in_the_shape_of_the_codec_it_is_defined_with() {
        let [equipped, meshes] = found(&sdk(BOX, BOX, TEXTS)).unwrap();
        assert_eq!([equipped.as_str(), meshes.as_str()], [EQUIPPED, MESHES]);
        // another SDK's, and one with more in a nested message
        let [equipped, _] = found(&sdk(BOX, BOX, &TEXTS.replace("10", "26"))).unwrap();
        assert_eq!(equipped, "3:urns:repeated:string");
        let more = format!("{BOX} message.more !== 0 && writer.uint32(21).float(message.more);");
        let [_, meshes] = found(&sdk(BOX, &more, TEXTS)).unwrap();
        assert_eq!(meshes, format!("{MESHES},2:more:default:float"));
    }

    #[test]
    fn a_minified_codec_is_read_alike() {
        let bundle = r#"var b;(function(n){function o(e,r=w.default.Writer.create()){return e.side!==0&&r.uint32(13).float(e.side),r}n.encode=o;function t(e,r){let a=e instanceof w.default.Reader?e:w.default.Reader.create(e);return a}n.decode=t})(b||(b={}));var c={COMPONENT_ID:1,serialize(e,r){let a=b.encode(e),i=new Uint8Array(a.finish(),0,a.len);r.writeBuffer(i,!1)},jsonSchema:{type:"object",properties:{},protocolBuffer:`PBThing`}};"#;
        let bundle = script(bundle);
        let shapes = shapes(&bundle).unwrap();
        assert_eq!(shapes["PBThing"], ["1:side:default:float"]);
    }

    #[test]
    fn an_encoder_written_out_where_its_codec_is_made_is_read_alike() {
        let definition = definition("PBThing");
        let inside = "e.at!==void 0&&Vector3.encode(e.at,t.uint32(10).fork()).ldelim()";
        for (codecs, said) in [
            // an object, as SDKs before 7.1.12 have one
            (
                format!("const Vector3 = {{\n  encode(message, writer = w.Writer.create()) {{ if (message.x !== 0) {{ writer.uint32(13).float(message.x); }} return writer; }},\n  decode(input) {{ return input; }}\n}};\nvar PBThing = {{ encode(e, t = w.Writer.create()) {{ return {inside}, t; }}, decode(e) {{ return e; }} }};"),
                "1:at:present:#1|1:x:default:float",
            ),
            // and a namespace as terser leaves it, its own name used again for the next
            (
                format!("var a, Vector3, PBThing;(a=Vector3||(Vector3={{}})).encode=function(e,t=w.Writer.create()){{return 0!==e.x&&t.uint32(13).float(e.x),t}},a.decode=function(e){{return e}},(a=PBThing||(PBThing={{}})).encode=function(e,t=w.Writer.create()){{return {inside},t}},a.decode=function(e){{return e}};"),
                "1:at:present:#1|1:x:default:float",
            ),
            // a member of a oneof in other quotes, as rolldown has one
            (
                codec("PBThing", "switch (message.is?.$case) { case `on`: writer.uint32(8).bool(message.is.on); break; } message.only?.$case === `one` && writer.uint32(16).bool(message.only.one);"),
                "1:is.on:oneof:bool,2:only.one:oneof:bool",
            ),
        ] {
            let bundle = script(&format!("{codecs}\n{definition}"));
            assert_eq!(shapes(&bundle).unwrap()["PBThing"], [said]);
        }
    }

    #[test]
    fn a_component_named_in_a_composite_is_not_defined_there() {
        let sdk = sdk(BOX, BOX, TEXTS);
        let data = "var composite = { components: [{ name: \"core::X\", jsonSchema: { properties: {}, protocolBuffer: \"PBMeshRenderer\" }, data: {} }] };\n";
        // before what defines it and after, with the code of another between
        for bundle in [
            sdk.replace(
                &definition("PBMeshRenderer"),
                &(data.to_owned() + &definition("PBMeshRenderer")),
            ),
            sdk.clone() + data,
        ] {
            assert_eq!(found(&bundle).unwrap(), [EQUIPPED, MESHES]);
        }
        // and one that nothing defines is no component of the bundle's
        assert!(shapes(&script(data)).unwrap().is_empty());
    }

    #[test]
    fn a_component_of_two_copies_is_in_the_shape_both_have() {
        let one = sdk(BOX, BOX, TEXTS);
        let older = sdk(BOX, BOX, &TEXTS.replace("10", "26"));
        let copy = |sdk: &str| {
            let names = ["PBMeshRenderer", "PBAvatarEquippedData"];
            names.iter().fold(sdk.to_owned(), |sdk, name| {
                sdk.replace(name, &format!("Second{name}"))
                    .replace(&format!("\"Second{name}\""), &format!("\"{name}\""))
            })
        };
        assert_eq!(
            found(&(one.clone() + &copy(&one))).unwrap(),
            [EQUIPPED, MESHES]
        );
        let both = script(&(one.clone() + &copy(&older)));
        let both = shapes(&both).unwrap();
        assert_eq!(
            both["PBAvatarEquippedData"],
            [EQUIPPED, "3:urns:repeated:string"]
        );
        assert_eq!(both["PBMeshRenderer"], [MESHES]);
        // a copy that calls its codecs through their modules tells nothing
        let common = definition("PBAvatarEquippedData")
            .replace("= PBAvatar", "= module_1.PBAvatar")
            .replace("var PB", "var Common");
        assert_eq!(found(&(one + &common)).unwrap(), [EQUIPPED, MESHES]);
        assert_eq!(
            shapes(&script(&common)).unwrap_err(),
            "PBAvatarEquippedData: its encoder is not found"
        );
    }

    #[test]
    fn a_component_whose_name_is_not_written_out_is_not_read() {
        let hidden = sdk(BOX, BOX, TEXTS).replace("\"PBMeshRenderer\"", "a0c(0x2016)");
        let hidden = script(&hidden);
        assert!(shapes(&hidden).unwrap_err().contains("by name"));
    }
}
