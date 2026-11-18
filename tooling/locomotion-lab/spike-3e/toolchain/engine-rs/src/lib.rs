//! Toolchain spike engine side: fuel injection (validated) and a wasmi host for QuickJS-ng.
//! Native: used by the `wasm-tool` and `qjs-wasmi` binaries. wasm32: raw C ABI for node / the browser.
pub mod instrument;
pub mod qjs;

#[cfg(target_arch = "wasm32")]
mod abi {
    use crate::qjs::{self, QjsCell, Status, Timings};
    use std::cell::RefCell;

    thread_local! {
        static OUT: RefCell<Vec<u8>> = RefCell::new(Vec::new());
        static CELL: RefCell<Option<QjsCell>> = RefCell::new(None);
        static IO: RefCell<[f64; 64]> = RefCell::new([0.0; 64]);
    }

    fn set_out(b: Vec<u8>) {
        OUT.with(|o| *o.borrow_mut() = b);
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

    /// Instrumented length (bytes at out_ptr) or -1 with a message at out_ptr.
    #[no_mangle]
    pub unsafe extern "C" fn instrument(ptr: *const u8, len: usize, max_pages: u32, init_fuel: i32, coarse: i32) -> i32 {
        let mode = if coarse != 0 { crate::instrument::Mode::Coarse } else { crate::instrument::Mode::Block };
        match crate::instrument::instrument(std::slice::from_raw_parts(ptr, len), max_pages, init_fuel, mode) {
            Ok(v) => {
                let n = v.len() as i32;
                set_out(v);
                n
            }
            Err(m) => {
                set_out(m.into_bytes());
                -1
            }
        }
    }

    #[no_mangle]
    pub unsafe extern "C" fn qjs_load(wp: *const u8, wl: usize, sp: *const u8, sl: usize, max_mem: usize, init_fuel: f64) -> i32 {
        let wasm = std::slice::from_raw_parts(wp, wl);
        let src = std::str::from_utf8(std::slice::from_raw_parts(sp, sl)).unwrap_or("");
        let engine = qjs::new_engine();
        let r = qjs::compile(&engine, wasm).and_then(|m| {
            let mut t = Timings { compile_us: 0.0, instantiate_us: 0.0, runtime_us: 0.0, eval_us: 0.0 };
            QjsCell::load(&engine, &m, src, max_mem, init_fuel as u64, &|| 0.0, &mut t)
        });
        match r {
            Ok(c) => {
                CELL.with(|x| *x.borrow_mut() = Some(c));
                0
            }
            Err(m) => {
                set_out(m.into_bytes());
                -1
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn qjs_io() -> *mut f64 {
        IO.with(|io| io.borrow_mut().as_mut_ptr())
    }

    /// 0 ok, 1 out of fuel, 2 JS exception, 3 trap, -1 not loaded.
    #[no_mangle]
    pub extern "C" fn qjs_step(fuel: f64) -> i32 {
        CELL.with(|c| {
            let mut c = c.borrow_mut();
            let Some(c) = c.as_mut() else { return -1 };
            IO.with(|io| match c.step(&mut io.borrow_mut(), fuel as u64) {
                Status::Ok => 0,
                Status::OutOfFuel => 1,
                Status::Exception => 2,
                Status::Trap => 3,
            })
        })
    }

    #[no_mangle]
    pub extern "C" fn qjs_fuel_used() -> f64 {
        CELL.with(|c| c.borrow().as_ref().map_or(0.0, |c| c.last_fuel as f64))
    }

    #[no_mangle]
    pub extern "C" fn qjs_memory() -> f64 {
        CELL.with(|c| c.borrow().as_ref().map_or(0.0, |c| c.memory_bytes() as f64))
    }

    // ---- plain cell module (exports memory, ioPtr, step) under wasmi --------------------------------
    struct Raw {
        store: wasmi::Store<wasmi::StoreLimits>,
        step: wasmi::TypedFunc<(), ()>,
        mem: wasmi::Memory,
        io: usize,
    }
    thread_local! {
        static RAW: RefCell<Option<Raw>> = RefCell::new(None);
    }

    #[no_mangle]
    pub unsafe extern "C" fn raw_load(wp: *const u8, wl: usize, max_mem: usize) -> i32 {
        let wasm = std::slice::from_raw_parts(wp, wl);
        let r = (|| -> Result<Raw, String> {
            let s = |e: wasmi::Error| e.to_string();
            let engine = qjs::new_engine();
            let module = wasmi::Module::new(&engine, wasm).map_err(s)?;
            let limits = wasmi::StoreLimitsBuilder::new().memory_size(max_mem).instances(1).memories(1).tables(1).build();
            let mut store = wasmi::Store::new(&engine, limits);
            store.limiter(|l| l);
            store.set_fuel(10_000_000).map_err(s)?;
            let inst = wasmi::Linker::new(&engine).instantiate_and_start(&mut store, &module).map_err(s)?;
            let io = inst.get_typed_func::<(), i32>(&store, "ioPtr").map_err(s)?.call(&mut store, ()).map_err(s)? as u32 as usize;
            let step = inst.get_typed_func::<(), ()>(&store, "step").map_err(s)?;
            let mem = inst.get_memory(&store, "memory").ok_or("no memory")?;
            Ok(Raw { store, step, mem, io })
        })();
        match r {
            Ok(x) => {
                RAW.with(|c| *c.borrow_mut() = Some(x));
                0
            }
            Err(m) => {
                set_out(m.into_bytes());
                -1
            }
        }
    }

    /// Inputs/outputs through the same 64-slot IO block as qjs_io.
    #[no_mangle]
    pub extern "C" fn raw_step(fuel: f64) -> i32 {
        RAW.with(|c| {
            let mut c = c.borrow_mut();
            let Some(c) = c.as_mut() else { return -1 };
            IO.with(|io| {
                let mut io = io.borrow_mut();
                {
                    let d = c.mem.data_mut(&mut c.store);
                    for k in 0..48 {
                        d[c.io + k * 8..c.io + k * 8 + 8].copy_from_slice(&io[k].to_le_bytes());
                    }
                }
                let _ = c.store.set_fuel(fuel as u64);
                match c.step.call(&mut c.store, ()) {
                    Ok(()) => {
                        let d = c.mem.data(&c.store);
                        for k in 48..53 {
                            io[k] = f64::from_le_bytes(d[c.io + k * 8..c.io + k * 8 + 8].try_into().unwrap());
                        }
                        0
                    }
                    Err(e) if e.as_trap_code() == Some(wasmi::TrapCode::OutOfFuel) => 1,
                    Err(_) => 3,
                }
            })
        })
    }
}
