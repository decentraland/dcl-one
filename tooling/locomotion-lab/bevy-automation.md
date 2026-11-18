Статус и история: Kata vg9g "TASK: locomotion — покадровая запись движения в Bevy (web)" (находки по автоматизации — комментарий «Устройство рекордера и находки по автоматизации»).

# Bevy web: запуск и управление для замеров — как пользоваться

Скрипты: `tooling/locomotion-lab/bevy-drive/`. Нужен работающий dev-сервер (vite на `localhost:5173`); у драйвера свой Chrome и временный профиль.

| Файл | Что делает |
| --- | --- |
| `driver-ext.mjs` | копия `local-harness/web-driver/driver.mjs` + `pageSend` (сырой CDP), `appEval`/`frameEval` (eval в app-iframe), `contextsSeen` |
| `lib.mjs` | `start` (флаги), `clickGuestStart` (ACCEPT AND PLAY настоящим CDP-кликом), `keyEvent` (доверенные клавиши) |
| `session.mjs` + `dc.sh` | долгоживущий браузер с управляющим портом 127.0.0.1:9333 |
| `suite.mjs`, `analyze.mjs` | прогон сценариев и анализ (см. `bevy-recorder.md`) |
| `probe-*.mjs` | пробы: удержание, fps, модификаторы, URL, закрытие вкладки |

## Долгоживущая сессия

```sh
cd tooling/locomotion-lab/bevy-drive
node session.mjs --guest-first \
  --chrome-flag=--disable-gpu-vsync --chrome-flag=--disable-frame-rate-limit \
  --url 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=-105,-141' \
  > session.log 2>&1 &
./dc.sh console '/world_state'                 # ждать "inWorld":true (~20–40 с)
./dc.sh console '/session_graphics fps 60'
./dc.sh key '{"code":"KeyW","down":true}'; sleep 2; ./dc.sh key '{"code":"KeyW","down":false}'
./dc.sh console '/player_position'
./dc.sh run 'suite.mjs {"fps":[60]}'
./dc.sh 'shot?name=x'                          # bevy-drive/x.jpg
./dc.sh quit                                   # закрыть Chrome и удалить профиль
```

## Правила

- `dc.sh` ставит `MSYS_NO_PATHCONV=1` (иначе Git Bash превращает `/world_state` в путь).
- Только `http://localhost:5173` (не `127.0.0.1`). Без `baseDomain` — `peer.dclnodes.io`.
- С `realm`/`position` в URL нужен `--guest-first`: консоль появляется только после входа.
- Headless; закрывать через `quit`. «frames: none» = вкладку закрыли.
- Видимый Chrome для dt real: окно на переднем плане, иначе браузер троттлит и теряет клавиши.
- Клавиши: W/A/S/D, walk `ControlLeft`, sprint `ShiftLeft`, прыжок `Space`.
- Чтение: `/player_position`, `/world_state` (`.position`), `/movement_state`, `/performance_state`.
- FPS: `/session_graphics fps <n>` (на сессию) или `/fps <n>`; на web это потолок, не фиксированный шаг.
- Повторный старт без перезагрузки: `/teleport x y` в тот же realm, ждать `inWorld` и нулевую скорость.
