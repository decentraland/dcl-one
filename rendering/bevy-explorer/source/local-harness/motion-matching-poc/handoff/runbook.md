# Запуск и воспроизведение Motion Matching

## Что запускать

| Задача | Стенд | Данные |
|---|---|---|
| Сравнить клипы, позы и траектории | `pivot-viewer/`, порт 8270 | Основные DCL и GASP экспорты. Остальные банки добавляют источники до 82 вариантов. |
| Оценить Jog на аватаре игрока | DCL Running Pivot Comparison как SDK7 portable, порт 8234 | `.local/dcl-pivot-ab/scene` и веб-сборка Bevy. |
| Сравнить с поведением Unreal GASP Mover | Motion Matching References, режим `Epic · Game Animation Sample 5.8 Mover · Live experiment` | Portable с живым банком, совместимая сборка Bevy и нужный вариант трека. |
| Повторить один замер | `tools/smoke.mjs`, сценарий `turn180-full-jog-W` | Внешний драйвер LOCOMOTION, SDK7 portable, фиксированный спавн и эталонная трасса. |

Далее `$Checkout` обозначает чистый клон DCL-ONE на ветке `feat/motion-matching-comparison-and-port` с кодом эксперимента. Анимации, модели и нативные трассы восстанавливаются отдельно под `.local/` внутри лаборатории. Исходные экспорты DCL, Epic и сторонних демо следует держать раздельно по происхождению.

```powershell
$Checkout = (Resolve-Path 'path/to/dcl-one').Path
$Source = Join-Path $Checkout 'rendering/bevy-explorer/source'
$Lab = Join-Path $Source 'local-harness/motion-matching-poc'
$Data = Join-Path $Lab '.local'
$Web = Join-Path $Source 'react-web'
```

Команды рассчитаны на Node 24, pnpm 12.21.0 и PowerShell. Драйвер замеров использует Chrome. Для экспорта DCL-клипов понадобятся Blender 5.2 и uv. Для нативного GASP используются UE 5.8 и установленный в нём Game Animation Sample.

## Браузерный стенд

```powershell
pnpm --dir "$Lab/pivot-viewer" install --frozen-lockfile
pnpm --dir "$Lab/pivot-viewer" run start
```

Открыть [стенд разворотов](http://127.0.0.1:8270/). По умолчанию видны авторский DCL Blender, процедурный DCL IK, GASP → DCL и исходный GASP. Для сверки удобно выбрать один темп, включить **Путь корня**, выбрать вид сверху и остановиться через **К развороту**. Скорость воспроизведения у каждого окна своя. У отдельных записей есть один исходный дубль. Панель в таком случае показывает его фактическую сторону.

Обязательные файлы относительно `$Data`:

| Назначение | Точные пути |
|---|---|
| Штатная поза и риг | `baseline/stock-clips/Jog.glb`, `dcl-retarget-look/DressedBaseMale.glb` |
| Корень для DCL | `dcl-pivot-ab/brake/jog-w-to-s-60hz.json` |
| Авторские клипы | `dcl-pivot-ab/authored-refined/manifest.json`, `Jog_AuthoredRefined_left.glb`, `Jog_AuthoredRefined_right.glb` из того же каталога |
| Процедурный IK | `dcl-pivot-ab/generated/manifest.json`, `DCL_Pivot_Generated_0.glb`, `DCL_Pivot_Generated_1.glb` из того же каталога |
| DCL-адаптации | `dcl-pivot-ab/donor/manifest.json`, `DCL_Pivot_100STYLE_{0,1}.glb`, `DCL_Pivot_O3DE_{0,1}.glb` из того же каталога |
| Сэмплы GASP | `night-gasp/export/GaspMannequin.glb`, `night-gasp/mover-rework/planar-runtime/{clips.json,clips.bin}`, `night-gasp/mover-rework/planar-timing-v5/{clip-timing.json,root-tracks.bin}` |

При полном наборе `/library.json` возвращает **82 режима** с **171 уникальным URL ассета**. Часть URL генерируется из банка на запуске. Пропущенный файл в дополнительном источнике может сократить меню без остановки сервера. Проверка полного набора:

```powershell
$site = 'http://127.0.0.1:8270'
$modes = Invoke-RestMethod "$site/library.json"
$paths = $modes | ForEach-Object {
  $_.model
  $_.jog
  $_.clips | ForEach-Object { $_.pose }
} | Where-Object { $_ } | Sort-Object -Unique
"Motions: $($modes.Count). Asset URLs: $($paths.Count)."
foreach ($path in $paths) {
  $null = Invoke-WebRequest -Method Head -Uri "$site$path" -ErrorAction Stop
}
```

Для восстановления полного набора нужны следующие дополнительные источники. Фигурные скобки в путях перечисляют файлы или варианты имён.

| Источник | Дополнительные файлы под `.local/` |
|---|---|
| Ранний DCL | `arcade-contact/src/turn-data.ts` и `arcade-contact/assets/animations/{Walk_Flow,Jog_Flow,Jog_Pivot,Run_Flow,Run_Pivot}_{0,1}.glb` |
| O3DE | `o3de-native/local-poses.f32`, `o3de-port-data/{Rin.glb,manifest.json,meta.json,o3de-skin-bind.ts}` |
| Holden, Simple, 100STYLE | `holden-upstream/resources/database.bin`, `holden-port-build/Holden.glb`, `simple-port-build/{Simple.glb,simple.db,simple-skin-bind.ts}`, `100style-prior-art-audit/{Neutral_FR,Neutral_FW,Rushed_FR}.bvh` |
| Voxell | `dcl-retarget/Voxell.glb`, ходьба из `voxell-upstream/assets/bvh/Walk/`, бег из `voxell-upstream/assets/bvh_not_use/Run/`, `voxell-pivot/{Left,Right} Turn 180.normalized.bvh`. Файлы ходьбы называются `Waking Turn Right 180.bvh` и `Walking Turn Left 180.bvh`. Файлы бега называются `Running Turn Left 180.bvh` и `Running Turn Right 180.bvh`. |
| ItsAshn | `night-itsashn/data/{ItsAshn.glb,itsashn.json}`, `night-itsashn/parity/turn180-full-{jog,run,walk}-W__fps60.{godot,input}.json` |
| Sousa, Orpan | `sousa-port-data/samples.{json,bin}`, `sousa-skin/{Sousa.glb,skeleton.json}`, `native-rig-agent-sousa-suite/godot/sousa-turn180-full-jog-W/native.jsonl` и `native.jsonl.rig.jsonl`, `orpan-port/meta.json`, `native-rig-agent-orpan-suite/orpan-turn180-full-{jog,run}-W/{actual-input.json,native-rig.json}` |
| Ponton, EMM | `ponton-port-data/{Joe.glb,joe-bind.ts,JLData.mmpose,JLData.mmskeleton}`, `emm-port-data/{Bryce.glb,bryce-bind.ts,EnvironmentObstaclesMMData.mmpose,EnvironmentObstaclesMMData.mmskeleton}` |
| Carousel | `carousel-data/{meta.json,ch24-bind.json,ch24.glb}`, `carousel-native/Assets/Resources/loco_database.bin.txt` |
| Kinema, MxM | `ground-parity/kinema-build/{Kinema.glb,kinema-bind.ts}`, `ground-parity/kinema-visual-oracle/{freestyle-seed-3,matrix-4-1}/{poses,unity}.jsonl`, `night-mxm/horizontal/turn180-full-{jog,run}-W__fps60.jsonl` |
| CMU, ACCAD | `mm-cmu-source/69_12.bvh`, `accad-native/{Male1_B15_WalkTurnAround,Male1_C17_RunTurnAround}.bvh` |

Скрипты подготовки исходных клипов лежат в `tools/reference`. `dcl-pivot-brake-replay.mjs` строит дорожку DCL в 30/60/120 Гц. `dcl-pivot-authored.py`, `dcl-pivot-generate.py`, `dcl-pivot-donor.py` и `dcl-pivot-gasp.py` собирают соответствующие ветки клипов. Их исходные данные шире этого манифеста. Если меняется родственная модель или версия клипов, проверить фазу входа и выхода, стопы, стороны разворота и единицы измерения до замены эталона. `build-reference-lab.ps1` — Windows-рецепт сборки общих референсов с MSVC/Emscripten и установленными исходными проектами. Он предполагает локальные импорты и абсолютные пути к установленным движкам.

## DCL Running Pivot Comparison в Bevy

Веб-сборка Explorer и SDK7 preview — два отдельных процесса. Из каталога `$Source` dev-сборку запускают через `just wasm` в Bash или совместимой оболочке с инструментами из `readme.md` Bevy Explorer. Рецепт собирает engine WASM, scene runtime, sandbox worker и HUD. Для повторения прежнего замера нужен проверенный пакет с `/engine/pkg/build-info.json`. Сам `just wasm` создаёт `/engine/pkg/manifest.json`, поэтому после него потребуется отдельно подготовить корректный `build-info.json` для фактической сборки. `tools/smoke.mjs` берёт оттуда `engineVersionSha` и сверяет с `/performance_state`. Зафиксируйте вариант сборки, SHA WASM и sandbox worker вместе с версией.

Готовая сцена лежит в `$Data/dcl-pivot-ab/scene`. Для запуска preview нужны `bin/game.js`, `scene.json`, `main.crdt`, `assets/animations/` и `.dclignore`. Для пересборки нужен также подготовленный `src/`. `tools/reference/stage-dcl-pivot-ab.py` собирает этот каталог из `arcade/`, общей траектории и манифестов четырёх вариантов. В базовом `.local/arcade-contact` нужны `main.crdt`, `.dclignore`, `tsconfig.json`, `scene.json`, `src/turn-data.ts` и GLB из упомянутой в нём таблицы `poses`. Скрипт проверяет скелет, фазы и по одному клипу на сторону. Установить зависимости из зафиксированного lockfile лаборатории. CLI брать из этого набора зависимостей.

```powershell
pnpm --dir $Lab install --frozen-lockfile
$SdkCli = Join-Path $Lab 'node_modules/@dcl/sdk-commands/dist/index.js'
$PivotScene = Join-Path $Data 'dcl-pivot-ab/scene'

# Если менялись входные клипы или исходники, подготовить сцену заново.
$Blender = 'C:/Program Files/Blender Foundation/Blender 5.2/blender.exe'
& $Blender --background --factory-startup --python-exit-code 1 --python "$Lab/tools/reference/stage-dcl-pivot-ab.py"

# Если пересобираем сцену, выполнить из её каталога с тем же SDK CLI.
Push-Location $PivotScene
try { node $SdkCli build --skip-install } finally { Pop-Location }

# Запуск в отдельной консоли с теми же переменными.
Push-Location $PivotScene
try {
  node $SdkCli start --port 8234 --no-browser --no-client --skip-build --no-watch
} finally { Pop-Location }
```

Для браузерного замера HUD нужен bridge на 8110. Существующий скомпилированный `.local/bridge` можно запустить через ту же команду preview с портом 8110. У этого пакета в `scene.json` указан `bin/index.js`. При пересборке bridge из исходников:

```powershell
pnpm --dir "$Web/bridge-scene" install --frozen-lockfile
pnpm --dir "$Web/bridge-scene" --filter @dcl/hashing build
pnpm --dir "$Web/bridge-scene" run build
pnpm --dir "$Web/bridge-scene" start --port 8110 --no-browser --no-client --skip-build --no-watch
```

Для подготовленной сборки Explorer запустить Vite в другой консоли:

```powershell
$env:BRIDGE_SCENE_PREVIEW = '0'
pnpm --dir $Web run dev --host localhost --port 5173 --strictPort --configLoader runner
```

Проверить `http://localhost:8110/about` и `http://localhost:5173/engine/pkg/build-info.json`. Для открытия игроком подходит [локальная ссылка на DCL portable](http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=24%2C44&portables=http%3A%2F%2Flocalhost%3A8234&bridgePort=8110&guest=1). `E` перебирает Quick, Brake, Generated IK, Blender Refined, O3DE Adapted и 100STYLE Adapted. В `/live_scenes` должны быть трек и `DCL Running Pivot Comparison` как portable. Для стокового контрольного прогона нужен только опубликованный `movecontroller.dcl.eth` на том же треке.

## GASP Mover в Bevy

У известного локального прогона сцена лежит в `.local/play-gasp-hurdle/reference`, локальная копия трека с полосой препятствий — в `.local/play-gasp-hurdle/track`. Для автоматических замеров есть отдельная сборка `.local/gasp-contract-stamped` с флагами `gaspLiveEnabled` и `gaspInputFrames`. Для передачи выбрать единственную проверенную конфигурацию и сохранить вместе с ней:

- `scene.json`, `main.crdt`, `bin/game.js`, `assets/`, `data/`, `.dclignore` и исходники stage. В `src/reference-assets.ts` проверяются флаги и манифест чанков.
- Веб-сборку Bevy с совместимой схемой `AvatarMovement.local_pose`. `references/gasp-mover/avatar-pose-wire.ts` дописывает позу поверх SDK-схемы. Движок принимает её в `crates/user_input/src/avatar_movement.rs` и применяет к живому аватару. Для прогона с точным вводом требуется также поток `movement_input`, реализованный в `crates/user_input/src/avatar_movement/input_frames.rs`.
- Отдельные хеши `bin/game.js`, engine WASM, sandbox worker и банков. Исторический `build-info.json` с именем `GASP Mover local avatar pose` содержит `dirtyFiles: 11`. Для воспроизводимого замера собрать чистую ветку и повторить проверку либо приложить подтверждённый бинарный артефакт с оригинальными сведениями о сборке.

Для ручного запуска поднять превью GASP-сцены на отдельном порту, например 8256, и передать её URL в `portables` в той же ссылке Explorer. В **DEBUG** выбрать `Epic · Game Animation Sample 5.8 Mover · Live experiment`. Проверить лог `[mm-references] ready: Epic…Mover…` и видимую позу аватара. Наличие движущегося манекена само по себе не подтверждает, что Bevy применил позу игроку. Для теста препятствий запустить соответствующую копию тестового трека как realm. Публичный Sepolia-просмотр трека подходит для ориентира и для плоского сценария. SDK7 portable и порт Mover публикуются отдельно от трека.

При восстановлении живого банка `tools/reference/stage-references.mjs` принимает `MM_REFERENCE_SCENE`, `MM_GASP=1`, `MM_GASP_LIVE_DIR`, `MM_GASP_INPUT_FRAMES=1` для stamped-ввода. Для прохождения препятствий дополнительно нужны `MM_GASP_TRAVERSAL_DIR` и `MM_GASP_TRAVERSAL_PLAYBACK_DIR` с совместимыми экспортами. В живом банке нужны `manifest.json`, `clips.bin`, `root-tracks.bin` и указанные в манифесте `bank-N.f32` и PCA-файлы. Сборка Motion Matching References читает и общие банки Simple, Holden, Ponton, O3DE и других режимов. Для первого прогона передавать уже собранный пакет. `gasp-export.py`, `gasp-mover-pose-prepare.ps1`, `gasp-mover-pose-capture.mjs` и `pack-gasp-mover-clips.mjs` — точки входа для восстановления нативных данных с UE 5.8. `gasp-mover-live-parity.mjs` сопоставляет экспортированный runtime с отдельным нативным NDJSON.

## Один проверяемый W→S

Подготовить `.agent-work/locomotion` внутри DCL-ONE. Для запуска `tools/smoke.mjs` передать checkout, внутри которого лежит этот каталог. Минимальный набор для данного теста — `bevy-drive/lib.mjs`, `bevy-drive/driver-ext.mjs`, `scenarios-anim-h/turn180-full-jog-W__fps60.json` и `scenarios-anim-h/turn180-full-run-W__fps60.json`. Run читается при инициализации скрипта даже в Jog A/B. В локальной версии `bevy-drive/lib.mjs` переменная `HERE` привязана к исходной машине. В копии для команды заменить значение на `import.meta.dirname`, сохранив тот же драйвер. Передавать команды и сценарии вместе, иначе из чистого клона `smoke.mjs` остановится до запуска браузера.

Сценарий держит W от 0 до 1,5 с, S от 1,5 до 3 с, затем 1,5 с без ввода. Целевой FPS 60, камера 0°, спавн на Locomotion Track `64,0,64`. Для воспроизведения прежних headless-замеров поднять локальный realm трека на 8135 командой `node "$Lab/tools/reference/offline-track.mjs" 8135`. Скрипт берёт закреплённую сцену с Worlds и отключает сетевую комнату, поэтому ему всё равно нужен доступ к Worlds. Для бенчмарка зафиксировать, какой трек и какая версия scene entity обслуживались.

```powershell
$env:MM_TEST_REALM = 'http://127.0.0.1:8135'

# Быстрый калибровочный прогон DCL IK при фиксированном dt.
node "$Lab/tools/smoke.mjs" $Checkout http://localhost:5173 --arcade --review --dcl-pivot-ab --pivot-input=ws --case=generated --fixed --tag=handoff-ws

# Видимый вариант того же теста с реальным dt, клавишами и записью кадров.
node "$Lab/tools/smoke.mjs" $Checkout http://localhost:5173 --arcade --review --dcl-pivot-ab --pivot-input=ws --case=generated --headed --external --tag=handoff-ws
```

Скрипт сверяет имя и хеш `bin/game.js` с тем, что отдаёт preview, проверяет версию Explorer и факт загрузки portable. В выводе для каждого дубля смотреть `reverseMs`, `halfMs`, `overshootCm`, `activeFrames` и ошибки выбора клипа. Команды сохраняют записи в `.local/dcl-pivot-ab/headless-handoff-ws` и `.local/dcl-pivot-ab/visible-handoff-ws`. Готовые исторические ориентиры лежат в `.local/dcl-pivot-ab/headless-final/generated.jsonl`, `.local/dcl-pivot-ab/visible-final/generated.jsonl` и `.local/dcl-pivot-ab/brake/controller-evidence.json`. Они содержат разные режимы dt, поэтому сравнивать каждый со своим. Числа отражают прохождение теста, визуальную фазу опоры и стиль проверить по кадрам.

Для калибровки и ревью сохранить входное событие, скорости и положение капсулы, направление аватара, активный клип с весом и следующий шаг. Этот smoke проверяет движение и выбранный клип. Для покадровой сверки костей запустить отдельный pose audit и проверить вид сверху и сбоку на живом аватаре. Для полного Jog A/B ещё нужен отдельный сценарий S→W. Текущий режим сравнения принимает `ws`, `ad`, `ad-gap` и `da-gap`.

## Что удалось проверить при подготовке

- На существующих данных выполнен путь загрузки реального `pivot-viewer/host.mjs` и его HTTP-обработчика. `/library.json` дал 82 режима. Для всех 171 уникальных URL моделей, Jog и клипов обработчик вернул 200. Серверы пользователя не переключались.
- Прочитаны локальные манифесты и заголовки трасс DCL A/B. Подтверждены готовый portable, отдельные fixed/headed записи Jog и локальный GASP Mover с чанками live bank и traversal. Подготовка DCL-сцены из перечисленных входных файлов проверена в отдельном временном каталоге в Blender 5.2.2. Результат — 6 режимов и 31 GLB.
- Чистая установка зависимостей, пересборка wasm и повторный прогон в Explorer остаются приёмкой передачи. Локальные данные уже присутствовали, установку и сборку для этого аудита не запускали.
