//! Native (desktop) variant: wasmtime (Cranelift JIT) with fuel + store memory limit.
//! Runs the converted AS cell and QuickJS-ng reactor + cell.js on recorded inputs; abort tests for QuickJS.
//! wt-bench <as-cell.wasm> <reactor.wasm> <cell.js> <inputs.bin> <ref-trace.bin> <bombs-dir>
use std::time::Instant;
use wasmtime::*;

struct Host {
    limits: StoreLimits,
}

fn pct(v: &mut Vec<f64>, p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

fn store(engine: &Engine, max_mem: usize) -> Store<Host> {
    let mut s = Store::new(engine, Host { limits: StoreLimitsBuilder::new().memory_size(max_mem).instances(1).memories(1).tables(2).build() });
    s.limiter(|h| &mut h.limits);
    s
}

fn wasi_stubs(linker: &mut Linker<Host>, module: &Module) -> Result<()> {
    for imp in module.imports() {
        let ExternType::Func(ft) = imp.ty() else { anyhow::bail!("non-func import") };
        let name = imp.name().to_string();
        linker.func_new(imp.module(), imp.name(), ft.clone(), move |mut caller, params, results| {
            let mem = caller.get_export("memory").and_then(|e| e.into_memory());
            let a = |i: usize| params.get(i).and_then(|v| v.i32()).unwrap_or(0);
            let mut put = |p: i32, b: &[u8]| {
                if let Some(m) = mem {
                    let _ = m.write(&mut caller, p as u32 as usize, b);
                }
            };
            let e = match name.as_str() {
                "clock_time_get" => {
                    put(a(2), &0u64.to_le_bytes());
                    0
                }
                "environ_sizes_get" | "args_sizes_get" => {
                    put(a(0), &0u32.to_le_bytes());
                    put(a(1), &0u32.to_le_bytes());
                    0
                }
                "environ_get" | "args_get" => 0,
                "proc_exit" => anyhow::bail!("proc_exit"),
                "fd_write" => 8,
                _ => 52,
            };
            if let Some(r) = results.get_mut(0) {
                *r = Val::I32(e);
            }
            Ok(())
        })?;
    }
    Ok(())
}

struct Qjs {
    store: Store<Host>,
    mem: Memory,
    call: TypedFunc<(i32, i64, i64, i32, i32), i64>,
    ctx: i32,
    step: i64,
    io: usize,
}

fn qjs_load(engine: &Engine, module: &Module, src: &str, max_mem: usize) -> Result<Qjs> {
    let mut st = store(engine, max_mem);
    st.set_fuel(5_000_000_000)?;
    let mut linker = Linker::new(engine);
    wasi_stubs(&mut linker, module)?;
    let inst = linker.instantiate(&mut st, module)?;
    let mem = inst.get_memory(&mut st, "memory").unwrap();
    inst.get_typed_func::<(), ()>(&mut st, "_initialize")?.call(&mut st, ())?;
    let malloc = inst.get_typed_func::<i32, i32>(&mut st, "malloc")?;
    let rt = inst.get_typed_func::<(), i32>(&mut st, "JS_NewRuntime")?.call(&mut st, ())?;
    inst.get_typed_func::<(i32, i32), ()>(&mut st, "JS_SetMaxStackSize")?.call(&mut st, (rt, 256 * 1024))?;
    let ctx = inst.get_typed_func::<i32, i32>(&mut st, "JS_NewContext")?.call(&mut st, rt)?;
    let mut cstr = |st: &mut Store<Host>, s: &str| -> Result<i32> {
        let p = malloc.call(&mut *st, s.len() as i32 + 1)?;
        mem.write(&mut *st, p as usize, s.as_bytes())?;
        mem.write(&mut *st, p as usize + s.len(), &[0])?;
        Ok(p)
    };
    let sp = cstr(&mut st, src)?;
    let fname = cstr(&mut st, "cell.js")?;
    let r = inst.get_typed_func::<(i32, i32, i32, i32, i32), i64>(&mut st, "JS_Eval")?.call(&mut st, (ctx, sp, src.len() as i32, fname, 0))?;
    if r >> 32 == 6 {
        anyhow::bail!("eval threw");
    }
    let get = inst.get_typed_func::<(i32, i64, i32), i64>(&mut st, "JS_GetPropertyStr")?;
    let g = inst.get_typed_func::<i32, i64>(&mut st, "JS_GetGlobalObject")?.call(&mut st, ctx)?;
    let k = cstr(&mut st, "__cell")?;
    let cell = get.call(&mut st, (ctx, g, k))?;
    let k = cstr(&mut st, "step")?;
    let step = get.call(&mut st, (ctx, cell, k))?;
    let k = cstr(&mut st, "io")?;
    let io = get.call(&mut st, (ctx, cell, k))?;
    let k = cstr(&mut st, "buffer")?;
    let buf = get.call(&mut st, (ctx, io, k))?;
    let ps = malloc.call(&mut st, 4)?;
    let io = inst.get_typed_func::<(i32, i32, i64), i32>(&mut st, "JS_GetArrayBuffer")?.call(&mut st, (ctx, ps, buf))? as u32 as usize;
    let call = inst.get_typed_func::<(i32, i64, i64, i32, i32), i64>(&mut st, "JS_Call")?;
    Ok(Qjs { store: st, mem, call, ctx, step, io })
}

fn replay(name: &str, inputs: &[f64], reft: &[f64], mut step: impl FnMut(&[f64], &mut [f64; 5]) -> (f64, u64)) {
    let n = inputs.len() / 48;
    let (mut times, mut fuels, mut maxd, mut bad) = (Vec::new(), Vec::new(), 0f64, 0);
    for i in 0..n {
        let mut out = [0f64; 5];
        let (us, fuel) = step(&inputs[i * 48..(i + 1) * 48], &mut out);
        times.push(us);
        fuels.push(fuel as f64);
        for k in 0..4 {
            maxd = maxd.max((out[k] - reft[i * 5 + k]).abs());
        }
        if out[4] != reft[i * 5 + 4] {
            bad += 1;
        }
    }
    let mean = times.iter().sum::<f64>() / n as f64;
    println!(
        "{name}: step us mean {mean:.2} p50 {:.2} p99 {:.2} max {:.1}; fuel/tick p50 {:.0} max {:.0}; vs JS max|d| {maxd:.2e} anims {bad}",
        pct(&mut times.clone(), 0.5),
        pct(&mut times.clone(), 0.99),
        pct(&mut times, 1.0),
        pct(&mut fuels.clone(), 0.5),
        pct(&mut fuels, 1.0)
    );
}

fn main() -> Result<()> {
    let a: Vec<String> = std::env::args().collect();
    let rd = |p: &str| std::fs::read(p).unwrap();
    let f64s = |b: Vec<u8>| -> Vec<f64> { b.chunks(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect() };
    let inputs = f64s(rd(&a[4]));
    let reft = f64s(rd(&a[5]));
    let mut cfg = Config::new();
    cfg.consume_fuel(true);
    let engine = Engine::new(&cfg)?;

    // AS cell
    let t = Instant::now();
    let m = Module::new(&engine, rd(&a[1]))?;
    println!("AS cell: compile {:.1} ms", t.elapsed().as_secs_f64() * 1e3);
    for round in 0..2 {
        let mut st = store(&engine, 16 << 20);
        st.set_fuel(10_000_000)?;
        let inst = Linker::new(&engine).instantiate(&mut st, &m)?;
        let mem = inst.get_memory(&mut st, "memory").unwrap();
        let io = inst.get_typed_func::<(), i32>(&mut st, "ioPtr")?.call(&mut st, ())? as u32 as usize;
        let step = inst.get_typed_func::<(), ()>(&mut st, "step")?;
        replay(&format!("wasmtime AS cell round {round}"), &inputs, &reft, |inp, out| {
            {
                let d = mem.data_mut(&mut st);
                for k in 0..48 {
                    d[io + k * 8..io + k * 8 + 8].copy_from_slice(&inp[k].to_le_bytes());
                }
            }
            st.set_fuel(10_000_000).unwrap();
            let s = Instant::now();
            step.call(&mut st, ()).unwrap();
            let us = s.elapsed().as_secs_f64() * 1e6;
            let fuel = 10_000_000 - st.get_fuel().unwrap();
            let d = mem.data(&st);
            for k in 0..5 {
                out[k] = f64::from_le_bytes(d[io + (48 + k) * 8..io + (49 + k) * 8].try_into().unwrap());
            }
            (us, fuel)
        });
    }

    // QuickJS
    let t = Instant::now();
    let qm = Module::new(&engine, rd(&a[2]))?;
    println!("QuickJS reactor: compile (Cranelift) {:.0} ms", t.elapsed().as_secs_f64() * 1e3);
    let src = String::from_utf8(rd(&a[3])).unwrap();
    let t = Instant::now();
    let mut q = qjs_load(&engine, &qm, &src, 32 << 20)?;
    println!("QuickJS load (instantiate + runtime + eval cell): {:.1} ms", t.elapsed().as_secs_f64() * 1e3);
    let budget = 50_000_000u64;
    for round in 0..2 {
        if round == 1 {
            q = qjs_load(&engine, &qm, &src, 32 << 20)?;
        }
        replay(&format!("wasmtime QuickJS round {round}"), &inputs, &reft, |inp, out| {
            {
                let d = q.mem.data_mut(&mut q.store);
                for k in 0..48 {
                    d[q.io + k * 8..q.io + k * 8 + 8].copy_from_slice(&inp[k].to_le_bytes());
                }
            }
            q.store.set_fuel(budget).unwrap();
            let s = Instant::now();
            let r = q.call.call(&mut q.store, (q.ctx, q.step, 3i64 << 32, 0, 0)).unwrap();
            let us = s.elapsed().as_secs_f64() * 1e6;
            assert!(r >> 32 != 6);
            let fuel = budget - q.store.get_fuel().unwrap();
            let d = q.mem.data(&q.store);
            for k in 0..5 {
                out[k] = f64::from_le_bytes(d[q.io + (48 + k) * 8..q.io + (49 + k) * 8].try_into().unwrap());
            }
            (us, fuel)
        });
    }
    let bud: u64 = std::env::var("BOMB_FUEL").ok().and_then(|s| s.parse().ok()).unwrap_or(10_000_000);
    let mut names: Vec<_> = std::fs::read_dir(&a[6])?.map(|e| e.unwrap().path()).collect();
    names.sort();
    for p in names {
        let src = std::fs::read_to_string(&p)?;
        let nm = p.file_name().unwrap().to_string_lossy().to_string();
        let mut q = match qjs_load(&engine, &qm, &src, 32 << 20) {
            Ok(q) => q,
            Err(e) => {
                println!("bomb {nm:<26} load aborted: {}", e.to_string().lines().next().unwrap_or(""));
                continue;
            }
        };
        q.store.set_fuel(bud)?;
        let s = Instant::now();
        let r = q.call.call(&mut q.store, (q.ctx, q.step, 3i64 << 32, 0, 0));
        let ms = s.elapsed().as_secs_f64() * 1e3;
        let used = bud - q.store.get_fuel().unwrap_or(0);
        let st = match r {
            Ok(v) if v >> 32 == 6 => "JS_EXCEPTION".to_string(),
            Ok(_) => "ok".to_string(),
            Err(e) => match e.downcast_ref::<Trap>() {
                Some(Trap::OutOfFuel) => "OUT_OF_FUEL".into(),
                Some(t) => format!("TRAP {t:?}"),
                None => "ERR".into(),
            },
        };
        println!("bomb {nm:<26} -> {st} in {ms:.2} ms, fuel {used}, memory {} MiB", q.mem.data_size(&q.store) >> 20);
    }
    Ok(())
}
