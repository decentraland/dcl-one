# The scene editor host

How the React HUD pins, offers, signs for and tests the editor. Read before changing `editorHost`, the preview realm or the browser's scene server.

Create hosts the scene editor: its pages in `library/ui/apps/hud/features/editorHost`, its config,
source and host contract in `library/explorer-core/features/editorHost`. Use its checked-in pin, host contract and gates below. Resolve external editor development guidance through authorized task context; keep the target build self-contained. Here:

- The editor arrives through `editorHost/config.ts`. On `PINNED_EDITOR.hosts` (decentraland.org) it
  is one version checked against its `editor.js` hash, with its editor scene pinned and
  `?editor-tag` ignored; a new version is a PR with the editor repo's
  `node packages/web/scripts/pin.mjs <version> decentraland.org`. Elsewhere a released host
  follows `RELEASED_EDITOR`'s npm dist-tag (`latest`, or `next` with `?editor-tag=next`), loaded
  from unpkg with no hash (`releasedPin` in `source.ts`).
- A released host (`RELEASED_EDITOR.hosts`) offers Create only to an entry url with
  `editor-features=experimental`; `advanced` reaches the editor as `features.advanced`
  (`editorFeatures` in `editorHost/config.ts`). Loopback always offers it. A link can set them:
  they hide the editor, they are not a boundary.
- Where it is offered, Create opens over the startup lobby with the world still held: from the
  lobby's button, for `?editor`, and for a new account whose link has `editor-features=experimental`.
  A scene opened there is the first realm entered (`session.editor.travel`). Leaving it, also while it
  loads or after it failed to open, shows the lobby again without a travel (`returnToLobby`). Its realm
  stays loaded behind the lobby, so Sign Out there loads the page again, as in world.
- The contract is `window.__dclEditorHost` (`editorHost/host/host.ts`). The editor never holds a
  key: the host signs. Inside the web shell's app frame `localStorage` throws, so identity and
  signing go through `lib/shell`.
- The preview realm (`../deploy/web/PREVIEW_REALM.md`) and the scene server
  (`deploy/web/engine/headless.*`, `src/headless`) are engine-side; prove changes with the `editor`
  and `preview-realm` gates (`playwright.gate.config.ts`, not in the public tree, and `e2e/README.md`) and the editor host tests
  (`src/test/editorHost*.test.tsx`, `library/ui/apps/hud/test/hosted/editorHost*.test.tsx`).
- When the editor needs the engine to behave differently, change the engine here, in its own PR.
