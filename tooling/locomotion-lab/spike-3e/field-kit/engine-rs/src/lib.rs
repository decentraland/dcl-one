//! Engine side of the movement cell: module validation + load-time fuel injection.
//!
//! `instrument` takes an untrusted cell module and returns a module that is safe to run on the
//! host's own wasm engine:
//!  * the input is fully validated (wasmparser, restricted feature set) before it is rewritten, and
//!    the output again after it (a module that names the not-yet-existing fuel global is invalid as
//!    given, so it is rejected instead of becoming valid);
//!  * a cell may import nothing and may not import memory; every memory gets a hard maximum;
//!  * an exported mutable i32 global `fuel` is added and charged per straight-line code segment
//!    ("block mode": after every loop/if/else/end the next segment pays its op count), trapping with
//!    `unreachable` when it goes negative; the global's initial value meters the start function;
//!  * memory.copy / memory.fill / memory.init also pay their byte length (1 fuel per 8 bytes), so one
//!    bulk op cannot buy unbounded time for a constant cost;
//!  * custom sections (names, debug info) are dropped.
//! `trusted` is for our own QuickJS build at build time: WASI preview1 function imports allowed,
//! default wasm features, no size limit. Raw C ABI for the wasm32 build, no imports.
use wasmparser::{Operator, Parser, Payload, Validator, WasmFeatures};

/// Largest accepted cell module.
pub const MAX_CELL_BYTES: usize = 1 << 20;

/// What a cell may use: MVP + the small post-MVP proposals AssemblyScript emits. No threads/shared
/// memory, SIMD, reference types, tail calls, exceptions, GC, memory64 or multi-memory.
pub fn cell_features() -> WasmFeatures {
    WasmFeatures::MVP
        | WasmFeatures::MUTABLE_GLOBAL
        | WasmFeatures::SATURATING_FLOAT_TO_INT
        | WasmFeatures::SIGN_EXTENSION
        | WasmFeatures::MULTI_VALUE
        | WasmFeatures::BULK_MEMORY
}

fn validate(wasm: &[u8], features: WasmFeatures) -> Result<(), String> {
    Validator::new_with_features(features).validate_all(wasm).map(|_| ()).map_err(|e| e.to_string())
}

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

/// if fuel < 0 { unreachable }
fn trap_if_negative(out: &mut Vec<u8>, g: u32) {
    out.push(0x23); // global.get
    leb_u32(out, g);
    out.extend_from_slice(&[0x41, 0x00, 0x48, 0x04, 0x40, 0x00, 0x0b]); // i32.const 0; i32.lt_s; if; unreachable; end
}

/// fuel -= cost; if fuel < 0 { unreachable }
fn charge(out: &mut Vec<u8>, g: u32, cost: u32) {
    out.push(0x23);
    leb_u32(out, g);
    out.push(0x41);
    sleb_i32(out, cost.min(i32::MAX as u32) as i32);
    out.push(0x6b); // i32.sub
    out.push(0x24); // global.set
    leb_u32(out, g);
    trap_if_negative(out, g);
}

/// Bulk op with its byte length on top of the stack: stash it, fuel -= len >> 3, push it back.
fn charge_len(out: &mut Vec<u8>, g: u32, scratch: u32) {
    out.push(0x21); // local.set
    leb_u32(out, scratch);
    out.push(0x23);
    leb_u32(out, g);
    out.push(0x20); // local.get
    leb_u32(out, scratch);
    out.extend_from_slice(&[0x41, 0x03, 0x76, 0x6b]); // i32.const 3; i32.shr_u; i32.sub
    out.push(0x24);
    leb_u32(out, g);
    trap_if_negative(out, g);
    out.push(0x20);
    leb_u32(out, scratch);
}

fn is_bulk(op: &Operator) -> bool {
    matches!(op, Operator::MemoryCopy { .. } | Operator::MemoryFill { .. } | Operator::MemoryInit { .. })
}

fn is_boundary(op: &Operator) -> bool {
    matches!(op, Operator::Loop { .. } | Operator::If { .. } | Operator::Else | Operator::End)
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

/// Copies the locals and appends one i32 scratch local when the body has a bulk op; returns its index.
fn write_locals(body: &wasmparser::FunctionBody, n_params: u32, has_bulk: bool, b: &mut Vec<u8>) -> Result<u32, String> {
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let mut lr = body.get_locals_reader().map_err(e)?;
    let groups = lr.get_count();
    let mut n_locals = 0u32;
    let mut bytes = Vec::new();
    for _ in 0..groups {
        let (n, ty) = lr.read().map_err(e)?;
        n_locals += n;
        leb_u32(&mut bytes, n);
        encode_valtype(&mut bytes, ty)?;
    }
    leb_u32(b, groups + has_bulk as u32);
    b.extend_from_slice(&bytes);
    if has_bulk {
        leb_u32(b, 1);
        b.push(0x7f);
    }
    Ok(n_params + n_locals)
}

/// Block mode: one charge per straight-line segment, at function entry and after every branch
/// target / structured boundary. Structural markers cost nothing (a C `switch` is N nested blocks
/// before one br_table), so fuel tracks executed ops closely, also in an interpreter loop.
fn rewrite_body(wasm: &[u8], body: &wasmparser::FunctionBody, n_params: u32, g: u32, out: &mut Vec<u8>) -> Result<(), String> {
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let mut costs: Vec<u32> = vec![0];
    let mut has_bulk = false;
    let mut r = body.get_operators_reader().map_err(e)?;
    while !r.eof() {
        let op = r.read().map_err(e)?;
        if !matches!(op, Operator::Block { .. } | Operator::Loop { .. } | Operator::Else | Operator::End | Operator::Nop) {
            *costs.last_mut().unwrap() += 1;
        }
        has_bulk |= is_bulk(&op);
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

fn read_count(wasm: &[u8], range: &std::ops::Range<usize>) -> (u32, usize) {
    let mut br = wasmparser::BinaryReader::new(&wasm[range.clone()], range.start);
    let n = br.read_var_u32().unwrap_or(0);
    (n, br.original_position())
}

/// Validates, caps memory at `max_pages`, injects fuel (initial value `init_fuel`, which meters the
/// start function). Returns the new module or the reason it was refused.
pub fn instrument(wasm: &[u8], max_pages: u32, init_fuel: i32, trusted: bool) -> Result<Vec<u8>, String> {
    let features = if trusted { WasmFeatures::default() } else { cell_features() };
    if !trusted && wasm.len() > MAX_CELL_BYTES {
        return Err(format!("module is {} bytes, limit {}", wasm.len(), MAX_CELL_BYTES));
    }
    validate(wasm, features).map_err(|e| format!("input rejected: {e}"))?;
    let e = |x: wasmparser::BinaryReaderError| x.to_string();
    let (mut imported_globals, mut defined_globals) = (0u32, 0u32);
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
                    let imp = imp.map_err(e)?;
                    match imp.ty {
                        wasmparser::TypeRef::Memory(_) => return Err("a module must not import memory".into()),
                        wasmparser::TypeRef::Func(_) if trusted && imp.module == "wasi_snapshot_preview1" => {}
                        wasmparser::TypeRef::Global(_) if trusted => imported_globals += 1,
                        _ if trusted => return Err(format!("import outside WASI: {}.{}", imp.module, imp.name)),
                        _ => return Err(format!("cells import nothing (found {}.{})", imp.module, imp.name)),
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
            rewrite_body(wasm, body, n_params, g, buf)?;
            *rem -= 1;
            if *rem == 0 {
                let (_, buf) = code.take().unwrap();
                section(&mut out, 10, &buf);
            }
            continue;
        }
        let Some((id, range)) = p.as_section() else { continue };
        if id == 0 {
            continue; // custom section: dropped
        }
        if !have_global && after_global(id) {
            let mut c = Vec::new();
            leb_u32(&mut c, 1);
            c.extend_from_slice(&our_global);
            section(&mut out, 6, &c);
            have_global = true;
        }
        if !have_export && after_export(id) {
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
                        return Err(format!("memory initial {} pages above the {} page cap", m.initial, max_pages));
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
    validate(&out, features).map_err(|e| format!("instrumented module invalid: {e}"))?;
    Ok(out)
}

#[cfg(target_arch = "wasm32")]
mod abi {
    use std::cell::RefCell;

    thread_local! {
        static OUT: RefCell<Vec<u8>> = RefCell::new(Vec::new());
    }

    #[no_mangle]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        let mut v = Vec::<u8>::with_capacity(len.max(1));
        let p = v.as_mut_ptr();
        std::mem::forget(v);
        p
    }

    #[no_mangle]
    pub unsafe extern "C" fn free(ptr: *mut u8, len: usize) {
        drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
    }

    #[no_mangle]
    pub extern "C" fn out_ptr() -> *const u8 {
        OUT.with(|o| o.borrow().as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn out_len() -> usize {
        OUT.with(|o| o.borrow().len())
    }

    /// Instrumented length (module bytes at out_ptr), or -1 with a UTF-8 message at out_ptr.
    #[no_mangle]
    pub unsafe extern "C" fn instrument(ptr: *const u8, len: usize, max_pages: u32, init_fuel: i32, trusted: i32) -> i32 {
        let r = crate::instrument(std::slice::from_raw_parts(ptr, len), max_pages, init_fuel, trusted != 0);
        let (n, bytes) = match r {
            Ok(v) => (v.len() as i32, v),
            Err(m) => (-1, m.into_bytes()),
        };
        OUT.with(|o| *o.borrow_mut() = bytes);
        n
    }
}

#[cfg(test)]
mod tests;
