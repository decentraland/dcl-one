//! Load-time fuel injection, derived from field-kit/engine-rs, with the fixes from the review:
//!  * the input module is validated before rewriting and the output after it (an input that refers to
//!    the not-yet-existing fuel global index is rejected instead of becoming valid);
//!  * memory.copy / memory.fill / memory.init charge their byte length (1 fuel per 8 bytes) on top of
//!    the static count, so one bulk op cannot buy unbounded time for a constant cost;
//!  * initial fuel is configurable so a start function is metered too;
//!  * imported memories are rejected; every defined memory is capped at max_pages.
//! Static charge per region = op count of that region (function entry, each loop header), an upper
//! bound of the ops one pass through it can execute, so fuel bounds executed ops (bulk ops charged by length).
use wasmparser::{Operator, Parser, Payload, Validator, WasmFeatures};

fn leb_u32(out: &mut Vec<u8>, mut v: u32) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
}

fn sleb_i32(out: &mut Vec<u8>, mut v: i32) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        let done = (v == 0 && b & 0x40 == 0) || (v == -1 && b & 0x40 != 0);
        out.push(if done { b } else { b | 0x80 });
        if done {
            break;
        }
    }
}

fn section(out: &mut Vec<u8>, id: u8, content: &[u8]) {
    out.push(id);
    leb_u32(out, content.len() as u32);
    out.extend_from_slice(content);
}

fn trap_if_negative(out: &mut Vec<u8>, g: u32) {
    out.push(0x23);
    leb_u32(out, g);
    out.push(0x41);
    out.push(0x00);
    out.push(0x48); // i32.lt_s
    out.push(0x04);
    out.push(0x40);
    out.push(0x00); // unreachable
    out.push(0x0b);
}

/// fuel -= cost; if fuel < 0 { unreachable }
fn charge(out: &mut Vec<u8>, g: u32, cost: u32) {
    out.push(0x23);
    leb_u32(out, g);
    out.push(0x41);
    sleb_i32(out, cost.min(i32::MAX as u32) as i32);
    out.push(0x6b);
    out.push(0x24);
    leb_u32(out, g);
    trap_if_negative(out, g);
}

/// Bulk op with the byte length on top of the stack: stash it, fuel -= len >> 3 (1 fuel per 8 bytes, ~ one i64 store), push it back.
fn charge_len(out: &mut Vec<u8>, g: u32, scratch: u32) {
    out.push(0x21);
    leb_u32(out, scratch); // local.set
    out.push(0x23);
    leb_u32(out, g);
    out.push(0x20);
    leb_u32(out, scratch);
    out.push(0x41);
    out.push(0x03);
    out.push(0x76); // i32.shr_u
    out.push(0x6b);
    out.push(0x24);
    leb_u32(out, g);
    trap_if_negative(out, g);
    out.push(0x20);
    leb_u32(out, scratch);
}

fn is_bulk(op: &Operator) -> bool {
    matches!(op, Operator::MemoryCopy { .. } | Operator::MemoryFill { .. } | Operator::MemoryInit { .. })
}

fn encode_valtype(out: &mut Vec<u8>, ty: wasmparser::ValType) -> Result<(), String> {
    use wasmparser::ValType::*;
    match ty {
        I32 => out.push(0x7f),
        I64 => out.push(0x7e),
        F32 => out.push(0x7d),
        F64 => out.push(0x7c),
        V128 => out.push(0x7b),
        Ref(r) if r == wasmparser::RefType::FUNCREF => out.push(0x70),
        Ref(r) if r == wasmparser::RefType::EXTERNREF => out.push(0x6f),
        Ref(_) => return Err("unsupported local reference type".into()),
    }
    Ok(())
}

/// Coarse: charge at function entry and loop headers, each charge = static op count of that region
/// (cheap, but a big `switch` loop pays its whole body per iteration). Block: charge at every branch
/// target / structured boundary (after loop, if, else, end), so a charge = ops of one straight-line
/// segment and fuel tracks executed ops closely.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    Coarse,
    Block,
}

fn is_boundary(op: &Operator) -> bool {
    matches!(op, Operator::Loop { .. } | Operator::If { .. } | Operator::Else | Operator::End)
}

fn rewrite_body_block(wasm: &[u8], body: &wasmparser::FunctionBody, n_params: u32, g: u32, out: &mut Vec<u8>) -> Result<(), String> {
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let mut costs: Vec<u32> = vec![0];
    let mut has_bulk = false;
    let mut r = body.get_operators_reader().map_err(e)?;
    while !r.eof() {
        let op = r.read().map_err(e)?;
        // structural markers execute no work (a switch is ~N nested `block`s before one br_table)
        if !matches!(op, Operator::Block { .. } | Operator::Loop { .. } | Operator::Else | Operator::End | Operator::Nop) {
            *costs.last_mut().unwrap() += 1;
        }
        if is_bulk(&op) {
            has_bulk = true;
        }
        if is_boundary(&op) {
            costs.push(0);
        }
    }
    let mut b = Vec::with_capacity(body.range().len() * 2);
    let scratch = write_locals(body, n_params, has_bulk, &mut b)?;
    charge(&mut b, g, costs[0]);
    let mut k = 0usize;
    let mut r = body.get_operators_reader().map_err(e)?;
    while !r.eof() {
        let (op, off) = r.read_with_offset().map_err(e)?;
        let end = r.original_position();
        if is_bulk(&op) {
            charge_len(&mut b, g, scratch);
        }
        b.extend_from_slice(&wasm[off..end]);
        if is_boundary(&op) {
            k += 1;
            if !r.eof() && costs[k] > 0 {
                charge(&mut b, g, costs[k]);
            }
        }
    }
    leb_u32(out, b.len() as u32);
    out.extend_from_slice(&b);
    Ok(())
}

fn write_locals(body: &wasmparser::FunctionBody, n_params: u32, has_bulk: bool, b: &mut Vec<u8>) -> Result<u32, String> {
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let mut lr = body.get_locals_reader().map_err(e)?;
    let groups = lr.get_count();
    let mut n_locals = 0u32;
    let mut locals_bytes = Vec::new();
    for _ in 0..groups {
        let (n, ty) = lr.read().map_err(e)?;
        n_locals += n;
        leb_u32(&mut locals_bytes, n);
        encode_valtype(&mut locals_bytes, ty)?;
    }
    leb_u32(b, groups + has_bulk as u32);
    b.extend_from_slice(&locals_bytes);
    if has_bulk {
        leb_u32(b, 1);
        b.push(0x7f);
    }
    Ok(n_params + n_locals)
}

fn rewrite_body(wasm: &[u8], body: &wasmparser::FunctionBody, n_params: u32, g: u32, out: &mut Vec<u8>) -> Result<(), String> {
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let mut costs: Vec<u32> = vec![0];
    let mut stack: Vec<bool> = vec![true];
    let mut meter: Vec<usize> = vec![0];
    let mut has_bulk = false;
    let mut r = body.get_operators_reader().map_err(e)?;
    while !r.eof() {
        let op = r.read().map_err(e)?;
        let top = *meter.last().unwrap_or(&0);
        costs[top] = costs[top].saturating_add(1);
        if is_bulk(&op) {
            has_bulk = true;
        }
        match op {
            Operator::Loop { .. } => {
                costs.push(0);
                stack.push(true);
                meter.push(costs.len() - 1);
            }
            Operator::Block { .. } | Operator::If { .. } | Operator::TryTable { .. } | Operator::Try { .. } => stack.push(false),
            Operator::End => {
                if stack.pop() == Some(true) {
                    meter.pop();
                }
            }
            _ => {}
        }
    }
    let mut b = Vec::with_capacity(body.range().len() + 64);
    let scratch = write_locals(body, n_params, has_bulk, &mut b)?;
    charge(&mut b, g, costs[0]);
    let mut loop_idx = 0usize;
    let mut r = body.get_operators_reader().map_err(e)?;
    while !r.eof() {
        let (op, off) = r.read_with_offset().map_err(e)?;
        let end = r.original_position();
        if is_bulk(&op) {
            charge_len(&mut b, g, scratch);
        }
        b.extend_from_slice(&wasm[off..end]);
        if let Operator::Loop { .. } = op {
            loop_idx += 1;
            charge(&mut b, g, costs[loop_idx]);
        }
    }
    leb_u32(out, b.len() as u32);
    out.extend_from_slice(&b);
    Ok(())
}

fn read_count(wasm: &[u8], range: &std::ops::Range<usize>) -> (u32, usize) {
    let mut br = wasmparser::BinaryReader::new(&wasm[range.clone()], range.start);
    let n = br.read_var_u32().unwrap_or(0);
    (n, br.original_position())
}

pub fn validate(wasm: &[u8]) -> Result<(), String> {
    Validator::new_with_features(WasmFeatures::default())
        .validate_all(wasm)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn instrument(wasm: &[u8], max_pages: u32, init_fuel: i32, mode: Mode) -> Result<Vec<u8>, String> {
    validate(wasm).map_err(|e| format!("input rejected: {e}"))?;
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let mut imported_globals = 0u32;
    let mut defined_globals = 0u32;
    let mut type_params: Vec<u32> = Vec::new();
    let mut func_types: Vec<u32> = Vec::new();
    for p in Parser::new(0).parse_all(wasm) {
        match p.map_err(e)? {
            Payload::TypeSection(s) => {
                for ft in s.into_iter_err_on_gc_types() {
                    type_params.push(ft.map_err(e)?.params().len() as u32);
                }
            }
            Payload::ImportSection(s) => {
                for imp in s {
                    match imp.map_err(e)?.ty {
                        wasmparser::TypeRef::Global(_) => imported_globals += 1,
                        wasmparser::TypeRef::Memory(_) => return Err("cells must not import memory".into()),
                        _ => {}
                    }
                }
            }
            Payload::FunctionSection(s) => {
                for f in s {
                    func_types.push(f.map_err(e)?);
                }
            }
            Payload::GlobalSection(s) => defined_globals = s.count(),
            _ => {}
        }
    }
    let g = imported_globals + defined_globals;
    let mut our_global = vec![0x7f, 0x01, 0x41];
    sleb_i32(&mut our_global, init_fuel);
    our_global.push(0x0b);
    let mut our_export = Vec::new();
    leb_u32(&mut our_export, 4);
    our_export.extend_from_slice(b"fuel");
    our_export.push(0x03);
    leb_u32(&mut our_export, g);

    let mut out = wasm[..8].to_vec();
    let (mut have_global, mut have_export) = (false, false);
    let mut code: Option<(u32, Vec<u8>)> = None;
    let mut body_idx = 0usize;
    let after_global = |id: u8| matches!(id, 7 | 8 | 9 | 12 | 10 | 11);
    let after_export = |id: u8| matches!(id, 8 | 9 | 12 | 10 | 11);
    for p in Parser::new(0).parse_all(wasm) {
        let p = p.map_err(e)?;
        if let Payload::CodeSectionEntry(body) = &p {
            let n_params = type_params[func_types[body_idx] as usize];
            body_idx += 1;
            let (rem, buf) = code.as_mut().ok_or("code entry outside code section")?;
            match mode {
                Mode::Coarse => rewrite_body(wasm, body, n_params, g, buf)?,
                Mode::Block => rewrite_body_block(wasm, body, n_params, g, buf)?,
            }
            *rem -= 1;
            if *rem == 0 {
                let (_, buf) = code.take().unwrap();
                section(&mut out, 10, &buf);
            }
            continue;
        }
        let Some((id, range)) = p.as_section() else { continue };
        if id != 0 && !have_global && after_global(id) {
            let mut c = Vec::new();
            leb_u32(&mut c, 1);
            c.extend_from_slice(&our_global);
            section(&mut out, 6, &c);
            have_global = true;
        }
        if id != 0 && !have_export && after_export(id) {
            let mut c = Vec::new();
            leb_u32(&mut c, 1);
            c.extend_from_slice(&our_export);
            section(&mut out, 7, &c);
            have_export = true;
        }
        match &p {
            Payload::MemorySection(s) => {
                let mut c = Vec::new();
                leb_u32(&mut c, s.count());
                for m in s.clone() {
                    let m = m.map_err(e)?;
                    if m.memory64 || m.shared || m.page_size_log2.is_some() {
                        return Err("unsupported memory type (memory64/shared/custom page size)".into());
                    }
                    if m.initial > max_pages as u64 {
                        return Err(format!("memory initial {} pages above the {} page limit", m.initial, max_pages));
                    }
                    let max = m.maximum.map_or(max_pages as u64, |x| x.min(max_pages as u64));
                    c.push(0x01);
                    leb_u32(&mut c, m.initial as u32);
                    leb_u32(&mut c, max as u32);
                }
                section(&mut out, 5, &c);
            }
            Payload::GlobalSection(_) | Payload::ExportSection(_) => {
                let (n, body_start) = read_count(wasm, &range);
                let mut c = Vec::new();
                leb_u32(&mut c, n + 1);
                c.extend_from_slice(&wasm[body_start..range.end]);
                if id == 6 {
                    c.extend_from_slice(&our_global);
                    have_global = true;
                } else {
                    c.extend_from_slice(&our_export);
                    have_export = true;
                }
                section(&mut out, id, &c);
            }
            Payload::CodeSectionStart { count, .. } => {
                let mut c = Vec::new();
                leb_u32(&mut c, *count);
                if *count == 0 {
                    section(&mut out, 10, &c);
                } else {
                    code = Some((*count, c));
                }
            }
            _ => section(&mut out, id, &wasm[range.clone()]),
        }
    }
    if !have_global || !have_export {
        return Err("module has no section after global/export to anchor the fuel global".into());
    }
    validate(&out).map_err(|e| format!("instrumented module invalid: {e}"))?;
    Ok(out)
}

pub fn stats(wasm: &[u8]) -> Result<String, String> {
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let (mut funcs, mut bulk, mut grow, mut loops, mut simd, mut tail, mut eh) = (0, 0, 0, 0, 0, 0, 0);
    let mut mem = String::new();
    let mut custom = String::new();
    for p in Parser::new(0).parse_all(wasm) {
        match p.map_err(e)? {
            Payload::MemorySection(m) => {
                for x in m {
                    let x = x.map_err(e)?;
                    mem += &format!("initial={} max={:?} ", x.initial, x.maximum);
                }
            }
            Payload::CustomSection(c) => custom += &format!("{}:{} ", c.name(), c.data().len()),
            Payload::CodeSectionEntry(body) => {
                funcs += 1;
                let mut r = body.get_operators_reader().map_err(e)?;
                while !r.eof() {
                    let op = r.read().map_err(e)?;
                    if is_bulk(&op) {
                        bulk += 1
                    }
                    match op {
                        Operator::MemoryGrow { .. } => grow += 1,
                        Operator::Loop { .. } => loops += 1,
                        Operator::ReturnCall { .. } | Operator::ReturnCallIndirect { .. } => tail += 1,
                        Operator::Try { .. } | Operator::TryTable { .. } | Operator::Throw { .. } => eh += 1,
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    Ok(format!("funcs={funcs} loops={loops} bulk_ops={bulk} memory.grow={grow} simd={simd} tail_calls={tail} eh={eh} memory: {mem} custom: {custom}"))
}
