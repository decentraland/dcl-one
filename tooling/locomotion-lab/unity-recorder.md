Статус и история: Kata v6ac "TASK: locomotion — покадровая запись движения в Unity Explorer".

# Unity Explorer: покадровый рекордер движения — как пользоваться

Код: `$UNITY_EXPLORER_DIR`, ветка `feat/locomotion-measurement`, `Explorer/Assets/DCL/Character/CharacterMotion/LocomotionRecorder/`
(MCP-инструменты — `LocomotionRecorder/Mcp/`). Документация в репо: `docs/locomotion.md`, `docs/mcp-automation.md`, `docs/app-arguments.md`.
Формат — `trace-format.md`. Рекордер работает только при `--debug` (или Editor / dev build).

## Флаги командной строки

`--locomotion-suite <папка|файл>`, `--locomotion-repeats N` (1), `--locomotion-out <dir>` (по умолчанию
`persistentDataPath/locomotion-traces`), `--locomotion-spawn x,y,z[,yaw]` (координаты сцены), `--locomotion-animations true|false` (false),
`--locomotion-input keyboard|component`, `--locomotion-dt real|fixed`, `--locomotion-quit`.
Файлы: `<out>/unity/<id>__fps<fps>__r<repeat>.jsonl`, repeat с 1.

Standalone (сборка из draft PR, `persistentDataPath` = `%USERPROFILE%\AppData\LocalLow\Decentraland\Explorer`, там же `Player.log`):
```
Decentraland.exe --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40
```
Площадка записей (решение 2026-11-17): трек 20,40 (sdk7-test-scenes PR #132) в `sdk7testscenes.dcl.eth` на zone; сцена грузится в Unity (проверено, Running/isReady), игрок спавнится в центре (мир 384,704, парсель 24,44). Телепорт внутри мира: `/goto-local` через MCP send_chat или `move_to` в мировых координатах (сцена + 320,640). Локальная сцена (`--realm http://127.0.0.1:8000 --local-scene true`) — только запасной вариант.
В world-realm Unity ставит игрока на spawn сцены мира (`--position` не держится): уже записанные jump/dj-трейсы так и записаны: в точке спавна мира 87,-1 (base 85,-2, ровная земля, не -105,-141) — допустимо; новые записи — на 20,40.
Горизонтальный dt-real эталон записан в realm `main` (заголовок: "no scene, parcel -105,-141", base [0,0], абсолютные координаты, DroneView); воспроизведение — запуск без `--realm`, `--position -105,-141` (не проверено).
Editor: сцена `Main` → `MainSceneLoader` → Debug Settings → App Parameters (каждый токен отдельным элементом), Play.
Изменение `Main.unity` не коммитить. Повтор/отмена — кнопки `Run suite` / `Cancel suite` в debug-панели `Locomotion: Recorder`.

## MCP (клиент уже запущен с `--mcp`)

Все инструменты возвращают один status: `runId`, `state` (idle|running|completed|cancelled), `phase`, `waitingForFocus`,
`scenario`/`scenarioIndex`/`repeat`, `runsDone`/`runsTotal`, `files[]` {path, scenario, repeat, frames, dropped, inputMismatchFrames}, `errors[]`, `note`.

- `run_locomotion_suite`: `suite` (абсолютный путь), `repeats` (1..100), `spawn` (`"x,y,z[,yaw]"`), `input` keyboard|component,
  `dt` real|fixed, `animations` (false), `out` (абсолютный путь). Возвращается сразу; отказ, если suite уже идёт.
- `get_locomotion_status`: `waitSec` (0..25).
- `cancel_locomotion_suite`: записанные файлы остаются.
- `set_avatar_animations`: `enabled`.

```
M=tooling/locomotion-lab/mcp.sh
$M 8123 tools/call '{"name":"run_locomotion_suite","arguments":{"suite":"tooling/locomotion-lab/scenarios","repeats":2,"input":"component","out":"tooling/locomotion-lab/traces/<run>"}}'
$M 8123 tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":25}}'
$M 8123 tools/call '{"name":"cancel_locomotion_suite","arguments":{}}'
$M 8123 tools/call '{"name":"set_avatar_animations","arguments":{"enabled":false}}'
```

- В Editor из терминала используйте `input: component` (keyboard ждёт фокуса Game view). В standalone фокус не нужен.
- Real dt в Editor не выше ~52 fps — эталон dt real только со standalone.
- Логи рекордера — категория `MCP`.

## Трейс Unity

Ключи как у Bevy. Только у Unity в `extra`: `kind`, `physics_tick` (кадры с фиксированным тиком), `vel_external`, `vel_gravity_y`,
`jump_count`, `glide`; header `dt_mode`. `vel` = `MoveVelocity.Velocity`.
