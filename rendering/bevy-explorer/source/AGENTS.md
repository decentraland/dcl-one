# bevy-explorer

- `deploy/web/`: what the web build ships: the page, the engine's JS, the service worker.
- `crates/`, `src/`: the engine (Rust). It runs natively and, built to wasm, in the browser. A
  local dev loop is the `justfile` here (`just wasm`, `just native-debug`); the distributable
  wasm build is `make web` in `apps/bevy-explorer` (`python3 build-web.py`).
- Before changing the scene editor host, read [`react-web/EDITOR_HOST.md`](react-web/EDITOR_HOST.md).
