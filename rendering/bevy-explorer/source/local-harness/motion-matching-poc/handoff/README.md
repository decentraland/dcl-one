# Передача эксперимента Motion Matching

Состояние на 8 декабря 2026 года. Получатели — Isa и Martin.

## С чего начать

1. [История и статус](history-and-status.md) описывает, как дошли от переноса штатной локомоции до портов Motion Matching и отдельного стенда клипов.
2. [Запуск и данные](runbook.md) ведёт от ветки и подготовленных экспортов до браузерного стенда, SDK7 portable и измерения в Bevy.
3. [Первый этап DCL Jog](next-milestone.md) даёт рабочую задачу с четырьмя реверсами, контрольными вариантами и критериями.
4. [Замеры Unity → Bevy](locomotion-parity.md) и [анимации и ориентация аватара](animation-parity.md) сохраняют полезные части двух сессий Claude. Текстовые экспорты диалогов — в отдельном пакете приложений.
5. [Карта KATA](kata-index.md) связывает решения, трекинг, выводы и открытые вопросы. [Внешние источники](external-references.md) — ссылки на оригинальные проекты, доклады, датасеты и лицензии.
6. [Комплект передачи](transfer-pack.md) описывает архивы для просмотра, анимационной итерации и внутренние приложения.

## Где что лежит

| Материал | Место |
|---|---|
| Ветка эксперимента | [feat/motion-matching-comparison-and-port в decentraland/dcl-one](https://github.com/decentraland/dcl-one/tree/feat/motion-matching-comparison-and-port). Зафиксированная реализация стенда — коммит `8fd618ed0a` feat(explorer): add motion matching turn comparison lab. |
| Код и инструменты | Ветка выше, `rendering/bevy-explorer/source/local-harness/motion-matching-poc/`. Здесь `arcade/`, `references/gasp-mover/`, `pivot-viewer/`, `tools/reference/`, `tools/smoke.mjs`. |
| Измерения исходного Unity Explorer | Открытый PR #10652 feat: locomotion recorder for frame-by-frame movement traces — https://github.com/decentraland/unity-explorer/pull/10652 |
| Тестовая сцена | [Locomotion Track, 20,40, Sepolia](https://decentraland.zone/jump/?dclenv=zone&realm=sdk7testscenes.dcl.eth&position=20,40). Открытый PR #132 feat: locomotion measurement track and geometry course at 20,40 — https://github.com/decentraland/sdk7-test-scenes/pull/132 |
| Экспорты | `.local/` рядом с PoC и набор эталонов `.agent-work/locomotion/` в измерительном checkout. См. манифесты и runbook перед переносом. |
| Трекинг | [Карта KATA](kata-index.md), проект DCL-ONE. |

## Что считать переданным

Получатель может восстановить исходный коммит, поставить данные по манифесту, открыть четыре окна стенда, переключить Jog и проверить один записанный W→S в Bevy. В отчёте указаны версии сцены и Explorer, откуда взялись клипы, какое измерение было повторено и какие условия остались незакрыты.
