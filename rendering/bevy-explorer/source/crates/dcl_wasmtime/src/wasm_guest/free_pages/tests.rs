use std::any::Any;

use dcl_types::{scene_response_channel, SceneId};

use super::{super::*, *};

/// A scene started in the interpreter guest, without its thread. It must not call the
/// engine: nobody is at the engine's ends of its channels.
struct Started {
    guest: Guest,
    runtime: tokio::runtime::Runtime,
    _engine: Box<dyn Any>,
}

impl Started {
    fn new(source: &str, is_server: bool) -> Self {
        prepare_runtime_files();
        Self::in_guest(interpreter().unwrap(), source, is_server)
    }

    fn in_guest(module: Module, source: &str, is_server: bool) -> Self {
        let scene_id = SceneId(bevy::prelude::Entity::from_raw(9));
        let (response_sx, response_rx) = scene_response_channel();
        let (renderer_sx, renderer_rx) = tokio::sync::mpsc::unbounded_channel();
        let (global_sx, global_rx) = tokio::sync::broadcast::channel(8);
        let state = Rc::new(RefCell::new(GuestState::default()));
        let kill_flag = KillFlag::default();
        init_state(
            &mut *state.borrow_mut(),
            CrdtStore::default(),
            CrdtContext::new(
                scene_id,
                "hash".to_owned(),
                "title".to_owned(),
                false,
                false,
                is_server,
            ),
            "test-wasm-scene".to_owned(),
            SceneJsFile(std::sync::Arc::new(source.to_owned())),
            CrdtComponentInterfaces::default(),
            SceneResponseSender::new(scene_id, response_sx),
            renderer_rx,
            global_rx,
            None,
            bevy::prelude::Vec3::ZERO,
            kill_flag.clone(),
        );
        let mut started = Self {
            guest: Guest::new(Code::Interpreter(module), state, kill_flag).unwrap(),
            runtime: tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap(),
            _engine: Box::new((response_rx, renderer_sx, global_sx)),
        };
        started.run(|guest| guest.on_start.call(&mut guest.store, ()));
        started
    }

    fn update(&mut self, ticks: usize) {
        for _ in 0..ticks {
            self.run(|guest| guest.on_update.call(&mut guest.store, 0.02));
        }
    }

    fn run(&mut self, enter: impl FnOnce(&mut Guest) -> wasmtime::Result<i32>) {
        let failed = self.guest.run(&self.runtime, enter).unwrap();
        assert!(!failed, "the scene threw");
    }
}

// What a scene no longer uses goes back to the system, and the scene does not notice: what
// it keeps is as it was, and it can use what was given back, and more, again.
#[test]
#[cfg_attr(
    not(feature = "embed-scene-runtime"),
    ignore = "needs the scene runtime built: see scene-runtime/README.md"
)]
fn a_server_gives_back_the_pages_a_scene_has_free() {
    const MIB: usize = 1024 * 1024;
    let source = r#"
        const MIB = 1024 * 1024;
        const sum = (bytes) => bytes.reduce((sum, byte) => (sum * 31 + byte) | 0, 7);
        const kept = new Uint8Array(MIB / 4).map((_, index) => index * 7);
        const names = Array.from({ length: 5000 }, (_, index) => ({ name: `entity ${index}` }));
        const expected = sum(kept);
        for (let left = Array.from({ length: 64 }, () => new Uint8Array(MIB / 4).fill(9)); left; left = null);
        let updates = 0;
        module.exports.onUpdate = async function () {
            updates += 1;
            if (sum(kept) !== expected) throw new Error('what the scene keeps changed');
            if (names.some(({ name }, index) => name !== `entity ${index}`)) throw new Error('so did its names');
            const again = new Uint8Array((updates % 2 ? 8 : 48) * MIB);
            if (again.some((byte) => byte !== 0)) throw new Error('new memory was not empty');
            again.fill(updates);
        };
    "#;
    let mut scene = Started::new(source, true);
    let nines = |guest: &Guest| {
        let data = guest.memory.unwrap().data(&guest.store);
        data.iter().filter(|byte| **byte == 9).count()
    };
    assert!(nines(&scene.guest) > 15 * MIB);
    // no more blocks than the host asks for
    let Guest {
        free_pages, store, ..
    } = &mut scene.guest;
    let free_pages = free_pages.as_ref().unwrap();
    assert_eq!(free_pages.hold.call(&mut *store, 2).unwrap() >> 32, 2);
    free_pages.release.call(&mut *store, ()).unwrap();
    let size = scene.guest.memory().used;
    let given_back = scene.guest.give_back().unwrap();
    assert!(given_back > 15 * MIB, "{given_back}");
    assert!(nines(&scene.guest) < MIB);
    assert_eq!(scene.guest.memory().used, size);
    for _ in 0..3 {
        scene.update(2);
        scene.guest.give_back().unwrap();
    }
    assert!(scene.guest.memory().used > size);
}

// The host relies on nothing a guest says it has free, and the guest cannot grow to say it.
#[test]
fn what_a_guest_names_as_free_is_checked() {
    const PAGE: u64 = 65_536;
    // what comes back of a guest that started with one page of memory, has three, and
    // answers with a list at `list` of `count` blocks: `len` bytes at `at`, twice for a list of
    // two, and empty ones
    let give_back = |list: u64, count: u64, at: u64, len: u64| -> wasmtime::Result<u64> {
        let wat = format!(
            r#"(module
                (memory (export "memory") 1 8192)
                (func (export "dcl_abi_version") (result i32) (i32.const 1))
                (func (export "dcl_resume") (result i32) (i32.const 0))
                (func (export "dcl_on_start") (result i32) (i32.const 0))
                (func (export "dcl_on_update") (param f64) (result i32) (i32.const 0))
                (func (export "dcl_hold_free_memory") (param i32) (result i64)
                    (if (i32.ne (memory.grow (i32.const 1)) (i32.const -1)) (then unreachable))
                    (i64.store (i32.const 1024) (i64.const {block}))
                    (if (i32.const {again})
                        (then (i64.store (i32.const 1032) (i64.const {block}))))
                    (i64.const {}))
                (func (export "dcl_release_free_memory")))"#,
            count << 32 | list,
            block = len << 32 | at,
            again = u8::from(count == 2),
        );
        let mut guest = Started::in_guest(Module::new(&ENGINE, wat).unwrap(), "", true).guest;
        let memory = guest.memory.unwrap();
        memory.grow(&mut guest.store, 2).unwrap();
        memory.data_mut(&mut guest.store)[PAGE as usize..].fill(1);
        let given_back = guest.give_back()? as u64;
        let data = memory.data(&guest.store);
        let zeros = data[PAGE as usize..].iter().filter(|byte| **byte == 0);
        assert_eq!(zeros.count() as u64, given_back);
        Ok(given_back)
    };
    for (at, len, given_back) in [
        (PAGE, 2 * PAGE, 2 * PAGE),
        (2 * PAGE, PAGE, PAGE),
        // the page it started with is left as it is
        (0, PAGE, 0),
        (0, 2 * PAGE, PAGE),
    ] {
        assert_eq!(give_back(1024, 1, at, len).unwrap(), given_back);
    }
    assert_eq!(give_back(1024, 0, PAGE, PAGE).unwrap(), 0);
    for (list, count, at, len) in [
        (1024, 1, PAGE, 2 * PAGE + 1),
        (1024, 1, 3 * PAGE, PAGE),
        (1024, 1, PAGE, u32::MAX.into()),
        (3 * PAGE, 1, PAGE, PAGE),
        (3 * PAGE - 8, 2, PAGE, PAGE),
        // together more than the memory
        (1024, 2, PAGE, 2 * PAGE),
        (1024, u64::from(MAX_BLOCKS) + 1, PAGE, 0),
        (1024, u32::MAX.into(), PAGE, 0),
    ] {
        let answer = give_back(list, count, at, len);
        assert!(answer.is_err(), "{list} {count} {at} {len}: {answer:?}");
    }
}

// Once after a scene's memory has grown, and not before it has settled.
#[test]
#[cfg_attr(
    not(feature = "embed-scene-runtime"),
    ignore = "needs the scene runtime built: see scene-runtime/README.md"
)]
fn free_pages_are_due_once_after_the_memory_has_grown() {
    let source = "module.exports.onUpdate = async function () {
        globalThis.more = new Uint8Array(4 << 20);
    };";
    assert!(Started::new(source, false).guest.free_pages.is_none());
    let mut scene = Started::new(source, true);
    let due = |scene: &mut Started, at: Option<Instant>| {
        let free_pages = scene.guest.free_pages.as_mut().unwrap();
        free_pages.due = at.or(free_pages.due);
        scene.guest.give_back_when_due().unwrap();
        scene.guest.free_pages.as_ref().unwrap().due
    };
    let first = due(&mut scene, None);
    assert!(first.is_some_and(|at| at > Instant::now()));
    assert_eq!(due(&mut scene, None), first);
    assert_eq!(due(&mut scene, Some(Instant::now())), None);
    assert_eq!(due(&mut scene, None), None);
    scene.update(1);
    assert!(due(&mut scene, None) > first);
}
