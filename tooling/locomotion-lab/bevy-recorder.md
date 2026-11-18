Статус и история: Kata vg9g "TASK: locomotion — покадровая запись движения в Bevy (web)".

# Bevy web: покадровый рекордер движения — как пользоваться

Код в дереве: `crates/user_input/src/movement_trace.rs` (команда), `crates/avatar/src/animate.rs` (`/avatar_animations`). Формат — `trace-format.md`.

## Команды консоли

- `/movement_trace play [--fps N] [--dt real|fixed] [--spawn x,y,z[,yaw]] [--repeat N] [--input keys|external] <JSON сценария>` —
  отвечает сразу (base parcel, сцена, spawn); дальше `status` (`spawning → settling → starting|armed → running → done|failed`),
  `fetch` (trace одной строкой; 577 кадров при 144 fps ≈ 200 КБ), `stop` (прервать, отпустить клавиши). Доступна во всех сборках.
- `--input external`: рекордер ждёт первого движения и считает его t=0, клавиши жмёт драйвер (контрольный прогон).
- `--dt fixed`: `TimeUpdateStrategy::ManualDuration(1/fps)` на прогон; fps через `SessionGraphics.fps_target`; всё возвращается после.
- Движок принимает строгий JSON; `//`-комментарии снимает драйвер.
- `/avatar_animations on|off` — пауза клипов своего аватара; `/footik` — foot IK отдельно.
- `/movement_state` — `requested`, `actual` (из `LastMovementStep`), скорости, прыжок.

## Трейс Bevy

Ключи как у Unity. Только у Bevy в `extra`: `scene_tick` (1 — ответ сцены в этом кадре), `vel_requested`, `vel_external`,
`start_pos` (header), `dt_mode` (header); footer `scene_tick_frames`. Нет `physics_tick/physics_dt/vel_gravity_y`.
`client_version` = `0.1.0 (bevy-web-<commit>)`. `vel` = смещение кадра / dt после коллизий.

## Драйвер (`bevy-drive/`)

- `node suite.mjs --fps 30,60,144 --repeats 2 [--dt fixed] [--control] [--scenarios <dir>] [--spawn x,y,z,yaw] [--out <dir>]` —
  поднимает headless Chrome, гостевой вход, ждёт сцену, `/avatar_animations off`, прогрев, затем сценарии × fps × повторы.
  По умолчанию пишет в `traces/bevy/…`, `--dt fixed` — `traces/bevy-fixeddt/…`, `--control` — `traces/bevy/control/…`.
  Внутри живой сессии: `./dc.sh run 'suite.mjs {"fps":[60]}'`.
- Прочие флаги: `--headed`, `--vsync` (видимый Chrome без снятия vsync — честный dt real), `--url <url>`,
  `--base x,y|any` (ожидаемый base parcel; по умолчанию 84,-6, для пустого парселя `any`), `--only <id-substring>[,…]`,
  `--spawn x,y,z,yaw|none`. Эталонная точка — пустой парсель -105,-141 без spawn (`--spawn none --base any`).
- `--control`: первый сценарий настоящими CDP-клавишами при `--input external`.
- `node analyze.mjs <dir>…` — ключевые числа по файлам и mean/spread по повторам (горизонталь и прыжок).
- `build-engine-wasm.sh` — пересборка только engine wasm на месте.
