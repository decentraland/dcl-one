# spike-3e/toolchain: TS креатора → AssemblyScript/QuickJS-wasm + fuel

Результаты и выводы — Kata htz8 «RESEARCH: locomotion — 3e: синхронная ячейка движения (задержка, тулчейн, безопасность)».

Файлы:
- `creator/*.ts`, `sdk/movement.ts` — примеры креатора и типы контракта
- `tools/to-as.mjs` (конвертер), `tools/pipeline.mjs` (сквозная проверка), `tools/corpus-stats.mjs`
- `as-sdk/*.ts`, `glue/as-glue.ts`, `glue/cell-glue.ts` — AS-порт SDK, glue для AS и JS/QuickJS
- `engine-rs/` — инъектор fuel (валидация, блочный режим), хост QuickJS в wasmi, wasm32 ABI; `wasmtime-rs/` — бенч wasmtime
- `host/*.mjs` — хосты и бенчи V8; `bombs/*.js` — тесты обрыва
- `dl/quickjs-ng-v0.18.0/` — скачанные официальные релизы

Перезапуск:
```sh
pnpm install
(cd engine-rs && cargo build --release)
node build-js.mjs
node host/run-js.mjs
node host/record.mjs
node tools/pipeline.mjs creator/controller.ts
node tools/pipeline.mjs creator/swim-ski.ts
engine-rs/target/release/wasm-tool.exe instrument dl/quickjs-ng-v0.18.0/qjs-wasi-reactor.wasm out/qjs-reactor.fuel.wasm 512 2000000000 block
node host/bench-qjs-v8.mjs out/qjs-reactor.fuel.wasm 1000000
node host/cap-test.mjs
node tools/corpus-stats.mjs ../../movement-scene/src corpus/tsconfig.json
```
