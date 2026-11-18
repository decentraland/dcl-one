//! Validator / injector structure tests (`cargo test --release`). Runtime behaviour (loops and bulk
//! ops run out of fuel, the memory cap holds) is checked on V8 by tests/node-acceptance.mjs.
use super::*;
use wasmparser::{Parser, Payload};

fn wat(s: &str) -> Vec<u8> {
    wat::parse_str(s).expect("wat")
}

fn cell(s: &str) -> Result<Vec<u8>, String> {
    instrument(&wat(s), 16, 1000, false)
}

#[test]
fn future_global_reference_is_rejected() {
    // index 1 does not exist in the input; after injection it would be `fuel`
    let r = cell(r#"(module (global (mut i32) (i32.const 0)) (func (export "f") (global.set 1 (i32.const 99))))"#);
    assert!(r.unwrap_err().starts_with("input rejected"));
}

#[test]
fn cells_import_nothing() {
    let r = cell(r#"(module (import "env" "now" (func (result f64))))"#);
    assert!(r.unwrap_err().contains("import nothing"));
    let r = instrument(&wat(r#"(module (import "env" "m" (memory 1)))"#), 16, 0, true);
    assert!(r.unwrap_err().contains("memory"));
}

#[test]
fn trusted_allows_only_wasi_functions() {
    let ok = r#"(module (import "wasi_snapshot_preview1" "fd_write" (func (param i32 i32 i32 i32) (result i32))) (memory 1) (func (export "f")))"#;
    assert!(instrument(&wat(ok), 16, 0, true).is_ok());
    let bad = r#"(module (import "env" "x" (func)) (memory 1) (func (export "f")))"#;
    assert!(instrument(&wat(bad), 16, 0, true).unwrap_err().contains("outside WASI"));
}

#[test]
fn disallowed_features_are_rejected() {
    for m in [
        r#"(module (memory 1 1 shared))"#,
        r#"(module (func (result v128) (v128.const i64x2 0 0)))"#,
        r#"(module (func $f (return_call $f)))"#,
    ] {
        assert!(cell(m).unwrap_err().starts_with("input rejected"), "{m}");
    }
}

#[test]
fn memory_is_capped() {
    let out = cell(r#"(module (memory (export "memory") 1) (func (export "f")))"#).unwrap();
    let mut seen = false;
    for p in Parser::new(0).parse_all(&out) {
        if let Payload::MemorySection(s) = p.unwrap() {
            for m in s {
                assert_eq!(m.unwrap().maximum, Some(16));
                seen = true;
            }
        }
    }
    assert!(seen);
    assert!(cell(r#"(module (memory 17))"#).unwrap_err().contains("page cap"));
}

#[test]
fn fuel_export_collision_is_rejected() {
    let r = cell(r#"(module (global (export "fuel") (mut i32) (i32.const 0)) (func (export "f")))"#);
    assert!(r.unwrap_err().starts_with("instrumented module invalid"));
}

#[test]
fn oversized_cell_is_rejected() {
    // a valid module made large by a custom section
    let mut big = wat(r#"(module (func (export "f")))"#);
    let mut custom = vec![0u8];
    let payload = vec![0u8; MAX_CELL_BYTES];
    let mut len = Vec::new();
    leb_u32(&mut len, payload.len() as u32 + 2);
    custom.extend(len);
    custom.extend([1, b'x']);
    custom.extend(payload);
    big.extend(custom);
    assert!(instrument(&big, 16, 0, false).unwrap_err().contains("limit"));
}

#[test]
fn output_has_fuel_and_drops_custom_sections() {
    let src = wat(r#"(module (@custom "note" "hello") (memory (export "memory") 1)
      (func (export "f") (local i32) (loop $l (br_if $l (local.get 0))) (memory.fill (i32.const 0) (i32.const 0) (i32.const 64))))"#);
    let out = instrument(&src, 16, 7, false).unwrap();
    let mut exports = vec![];
    for p in Parser::new(0).parse_all(&out) {
        match p.unwrap() {
            Payload::ExportSection(s) => exports.extend(s.into_iter().map(|x| x.unwrap().name.to_string())),
            Payload::CustomSection(_) => panic!("custom section kept"),
            _ => {}
        }
    }
    assert!(exports.contains(&"fuel".to_string()));
}
