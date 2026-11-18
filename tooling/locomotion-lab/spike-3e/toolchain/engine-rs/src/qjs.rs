//! QuickJS-ng (official `qjs-wasi-reactor.wasm`, WASI preview1 imports stubbed) run by wasmi with fuel and
//! a store memory limit. The cell source is compiled inside the sandbox (JS_Eval), never accepted as bytecode.
use wasmi::{
    Config, Engine, Error, ExternType, Instance, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder, TrapCode, TypedFunc,
    Val,
};

pub const IO_IN: usize = 48;
pub const IO_OUT: usize = 5;
const TAG_EXCEPTION: i64 = 6;
const UNDEFINED: i64 = 3i64 << 32;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Status {
    Ok,
    OutOfFuel,
    Exception,
    Trap,
}

pub struct QjsCell {
    pub store: Store<StoreLimits>,
    mem: Memory,
    call: TypedFunc<(i32, i64, i64, i32, i32), i64>,
    free_value: TypedFunc<(i32, i64), ()>,
    ctx: i32,
    step_fn: i64,
    io_ptr: usize,
    pub last_fuel: u64,
}

fn wasi_stubs(linker: &mut Linker<StoreLimits>, module: &Module) -> Result<(), Error> {
    for imp in module.imports() {
        let ExternType::Func(ft) = imp.ty() else {
            return Err(Error::new(format!("unexpected non-function import {}::{}", imp.module(), imp.name())));
        };
        if imp.module() != "wasi_snapshot_preview1" {
            return Err(Error::new(format!("import outside the WASI stub list: {}::{}", imp.module(), imp.name())));
        }
        let name = imp.name().to_string();
        linker.func_new(imp.module(), imp.name(), ft.clone(), move |mut caller, params, results| {
            let mem = caller.get_export("memory").and_then(|e| e.into_memory());
            let mut put = |ptr: i32, bytes: &[u8]| {
                if let Some(m) = mem {
                    let _ = m.write(&mut caller, ptr as u32 as usize, bytes);
                }
            };
            let arg = |i: usize| params.get(i).and_then(|v| v.i32()).unwrap_or(0);
            let errno = match name.as_str() {
                // deterministic clock: always 0
                "clock_time_get" => {
                    put(arg(2), &0u64.to_le_bytes());
                    0
                }
                "environ_sizes_get" | "args_sizes_get" => {
                    put(arg(0), &0u32.to_le_bytes());
                    put(arg(1), &0u32.to_le_bytes());
                    0
                }
                "environ_get" | "args_get" => 0,
                "proc_exit" => return Err(Error::i32_exit(arg(0))),
                "fd_write" => 8, // EBADF: output is dropped
                _ => 52,         // ENOSYS
            };
            if let Some(r) = results.get_mut(0) {
                *r = Val::I32(errno);
            }
            Ok(())
        })?;
    }
    Ok(())
}

fn cstr(store: &mut Store<StoreLimits>, malloc: &TypedFunc<i32, i32>, mem: &Memory, s: &str) -> Result<i32, Error> {
    let p = malloc.call(&mut *store, s.len() as i32 + 1)?;
    mem.write(&mut *store, p as usize, s.as_bytes()).map_err(|e| Error::new(e.to_string()))?;
    mem.write(&mut *store, p as usize + s.len(), &[0]).map_err(|e| Error::new(e.to_string()))?;
    Ok(p)
}

fn tf<P: wasmi::WasmParams, R: wasmi::WasmResults>(inst: &Instance, store: &Store<StoreLimits>, n: &str) -> Result<TypedFunc<P, R>, String> {
    inst.get_func(store, n).ok_or(format!("missing export {n}"))?.typed::<P, R>(store).map_err(|e| e.to_string())
}

pub struct Timings {
    pub compile_us: f64,
    pub instantiate_us: f64,
    pub runtime_us: f64,
    pub eval_us: f64,
}

pub fn new_engine() -> Engine {
    let mut config = Config::default();
    config.consume_fuel(true);
    Engine::new(&config)
}

pub fn compile(engine: &Engine, wasm: &[u8]) -> Result<Module, String> {
    Module::new(engine, wasm).map_err(|e| e.to_string())
}

impl QjsCell {
    pub fn load(
        engine: &Engine,
        module: &Module,
        source: &str,
        max_mem: usize,
        init_fuel: u64,
        now: &dyn Fn() -> f64,
        t: &mut Timings,
    ) -> Result<QjsCell, String> {
        let s = |x: Error| x.to_string();
        let t0 = now();
        let limits = StoreLimitsBuilder::new().memory_size(max_mem).instances(1).memories(1).tables(2).build();
        let mut store = Store::new(engine, limits);
        store.limiter(|l| l);
        store.set_fuel(init_fuel).map_err(s)?;
        let mut linker = Linker::<StoreLimits>::new(engine);
        wasi_stubs(&mut linker, module).map_err(s)?;
        let inst: Instance = linker.instantiate_and_start(&mut store, module).map_err(s)?;
        let mem = inst.get_memory(&store, "memory").ok_or("no memory")?;
        tf::<(), ()>(&inst, &store, "_initialize")?.call(&mut store, ()).map_err(s)?;
        let t1 = now();
        let malloc = tf::<i32, i32>(&inst, &store, "malloc")?;
        let rt = tf::<(), i32>(&inst, &store, "JS_NewRuntime")?.call(&mut store, ()).map_err(s)?;
        // QuickJS' own accounting is a soft second line; the store limit above is the hard one
        tf::<(i32, i32), ()>(&inst, &store, "JS_SetMemoryLimit")?.call(&mut store, (rt, (max_mem / 2) as i32)).map_err(s)?;
        tf::<(i32, i32), ()>(&inst, &store, "JS_SetMaxStackSize")?.call(&mut store, (rt, 256 * 1024)).map_err(s)?;
        let ctx = tf::<i32, i32>(&inst, &store, "JS_NewContext")?.call(&mut store, rt).map_err(s)?;
        let t2 = now();
        let src = cstr(&mut store, &malloc, &mem, source).map_err(s)?;
        let fname = cstr(&mut store, &malloc, &mem, "cell.js").map_err(s)?;
        let eval = tf::<(i32, i32, i32, i32, i32), i64>(&inst, &store, "JS_Eval")?;
        let free_value = tf::<(i32, i64), ()>(&inst, &store, "JS_FreeValue")?;
        let r = eval.call(&mut store, (ctx, src, source.len() as i32, fname, 0)).map_err(s)?;
        if r >> 32 == TAG_EXCEPTION {
            return Err("cell source threw during evaluation".into());
        }
        free_value.call(&mut store, (ctx, r)).map_err(s)?;
        let get = tf::<(i32, i64, i32), i64>(&inst, &store, "JS_GetPropertyStr")?;
        let global = tf::<i32, i64>(&inst, &store, "JS_GetGlobalObject")?.call(&mut store, ctx).map_err(s)?;
        let k_cell = cstr(&mut store, &malloc, &mem, "__cell").map_err(s)?;
        let k_step = cstr(&mut store, &malloc, &mem, "step").map_err(s)?;
        let k_io = cstr(&mut store, &malloc, &mem, "io").map_err(s)?;
        let k_buf = cstr(&mut store, &malloc, &mem, "buffer").map_err(s)?;
        let cell = get.call(&mut store, (ctx, global, k_cell)).map_err(s)?;
        let step_fn = get.call(&mut store, (ctx, cell, k_step)).map_err(s)?;
        let io = get.call(&mut store, (ctx, cell, k_io)).map_err(s)?;
        let buf = get.call(&mut store, (ctx, io, k_buf)).map_err(s)?;
        let psize = malloc.call(&mut store, 4).map_err(s)?;
        let io_ptr = tf::<(i32, i32, i64), i32>(&inst, &store, "JS_GetArrayBuffer")?
            .call(&mut store, (ctx, psize, buf))
            .map_err(s)?;
        if io_ptr == 0 {
            return Err("__cell.io is not an ArrayBuffer view".into());
        }
        let t3 = now();
        t.instantiate_us = (t1 - t0) * 1e3;
        t.runtime_us = (t2 - t1) * 1e3;
        t.eval_us = (t3 - t2) * 1e3;
        let call = tf::<(i32, i64, i64, i32, i32), i64>(&inst, &store, "JS_Call")?;
        Ok(QjsCell { store, mem, call, free_value, ctx, step_fn, io_ptr: io_ptr as u32 as usize, last_fuel: 0 })
    }

    pub fn step(&mut self, io: &mut [f64; 64], fuel: u64) -> Status {
        {
            let data = self.mem.data_mut(&mut self.store);
            for k in 0..IO_IN {
                let o = self.io_ptr + k * 8;
                data[o..o + 8].copy_from_slice(&io[k].to_le_bytes());
            }
        }
        let _ = self.store.set_fuel(fuel);
        let r = self.call.call(&mut self.store, (self.ctx, self.step_fn, UNDEFINED, 0, 0));
        let left = self.store.get_fuel().unwrap_or(0);
        self.last_fuel = fuel - left.min(fuel);
        match r {
            Ok(v) if v >> 32 == TAG_EXCEPTION => Status::Exception,
            Ok(v) => {
                let _ = self.free_value.call(&mut self.store, (self.ctx, v));
                let data = self.mem.data(&self.store);
                for k in IO_IN..IO_IN + IO_OUT {
                    let o = self.io_ptr + k * 8;
                    io[k] = f64::from_le_bytes(data[o..o + 8].try_into().unwrap());
                }
                Status::Ok
            }
            Err(e) if e.as_trap_code() == Some(TrapCode::OutOfFuel) => Status::OutOfFuel,
            Err(_) => Status::Trap,
        }
    }

    pub fn memory_bytes(&self) -> usize {
        self.mem.data(&self.store).len()
    }
}
