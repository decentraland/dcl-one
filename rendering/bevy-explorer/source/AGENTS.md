# bevy-explorer

- `deploy/web/`: what the web build ships: the page, the engine's JS, the service worker.
- `crates/`, `src/`: the engine (Rust). It runs natively and, built to wasm, in the browser. A
  local dev loop is the `justfile` here (`just wasm`, `just native-debug`); the distributable
  wasm build is `make web` in `apps/bevy-explorer` (`python3 build-web.py`).
- Before changing the scene editor host (`library/ui/apps/hud/features/editorHost`,
  `library/explorer-core/features/editorHost`), the preview realm (`deploy/web/PREVIEW_REALM.md`)
  or the browser's scene server (`deploy/web/engine/headless.*`, `src/headless`), read
  [`react-web/EDITOR_HOST.md`](react-web/EDITOR_HOST.md).
