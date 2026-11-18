# spike-3e: стенд задержки синхронной ячейки на web

Результаты и выводы — Kata htz8 «RESEARCH: locomotion — 3e: синхронная ячейка движения (задержка, тулчейн, безопасность)».

```sh
cd tooling/locomotion-lab/spike-3e
pnpm install
pnpm run build            # build/: movement.as.wasm, movement.porf.wasm, movement.plain.js, qjs-cell.js
node make-plans.mjs
node run-bench.mjs smoke  # ~30 с
node run-bench.mjs micro paced144 paced60 pacedRaf load144   # ~12 мин → results/*.json
node summarize.mjs micro paced144 paced60 pacedRaf load144
```

`run-bench.mjs` поднимает `server.mjs` на 127.0.0.1:8737 (`PORT=`) с COOP/COEP, запускает headless Chrome (`CHROME=`) с профилем `.chrome-profile`, принимает результаты по POST и закрывает всё. Вручную: `node server.mjs paced144` → `http://127.0.0.1:8737/`.

Файлы: `cell/movement.ts`, `cell/sdk.ts` (AS); `cell/movement.plain.ts` (JS/QuickJS/Porffor); `web/*`; `results/*.json`.
Подпапки: `toolchain/` (TS → AS → wasm, инъекция fuel; свой README), `field-kit/` (замер на устройствах; `INSTRUCTIONS.txt`).
