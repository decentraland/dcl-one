# bevy-drive: скрипты замеров Bevy web

Статус, решения и runbook: Kata dbxf «EPIC: locomotion — ощущение передвижения как в Unity Explorer» и 2eaj «DOC: locomotion — runbook: правила, репозитории, как гонять клиенты и анализ». Все команды из `tooling/locomotion-lab`.

Сборка и серверы:
- `bash bevy-drive/build-wasm.sh > logs/wasm-build-<sha>.log 2>&1` — движок + scene-runtime wasm на месте, без ts-bindings и npm install, без dev server (~5–18 мин).
- `bash bevy-drive/build-engine-wasm.sh` — только движок, для уже запущенного dev server.
- `SKIP_ENGINE=1 SKIP_INSTALL=1 bash bevy-drive/wasm-dev-noopen.sh` — vite `http://localhost:5173`, без `--open`. Не запускать `.agent-work/wasm-dev.sh` (открывает браузер).
- `bash bevy-drive/serve-local-scene.sh start|verify|stop` — сцена из дерева на :8010; в URL `portables=http%3A%2F%2Flocalhost%3A8010`.

Прогоны:
- `node bevy-drive/stage.mjs <stage-dir> [--out <dir>] [--headless] [--fps 60] [--repeats n] [--preflight-only]` — стадия против `expect.json` (см. `stages/README.txt`).
- `node bevy-drive/suite.mjs --fps 30,60,144 --repeats 2 [--dt fixed] [--control]` — весь набор, свой Chrome.
- `node bevy-drive/session.mjs [--headed] [--url <url>] [--port 9333]` + `bash bevy-drive/dc.sh <endpoint> [body]` — долгоживущая сессия для проб.
- `probe-*.mjs` — разовые пробы (заголовок каждого файла — как запускать).

Анализ:
- `node bevy-drive/analyze.mjs <dir>...` — метрики горизонтали (стоп и пик по `vel`); работает и для Unity.
- `node bevy-drive/jump-table.mjs <dir>...` — метрики прыжка.
- `node bevy-drive/gen-jump-scenarios.mjs` — пишет `scenarios-jump/`.
