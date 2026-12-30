# Translations

The Creator Hub's texts live in
`packages/creator-hub/renderer/src/modules/store/translation/locales`, one JSON file per language.
English (`en.json`) is the source; write and change texts there. The scene editor
(`packages/inspector`) is not translated.

## After changing English texts

Run in `packages/creator-hub`, then review the diff and commit it with your change:

```bash
pnpm run translate
```

It translates only the texts that are new or whose English changed, in every language, removes the
ones English no longer has, and checks that placeholders and tags survived. It calls the Claude API
with your own account: sign in with `ant auth login`, or set `ANTHROPIC_API_KEY`
([`ant` CLI](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart)).

Without API access, translate by hand or with a coding agent:

```bash
pnpm run translate --export pending.json
pnpm run translate --import translated.json
```

The export lists, for each language, the English text of each key and its previous translation. Add a
`translation` to each item and import the file:
`{ "es": { "navbar.menu.home": { "english": "Home", "translation": "Inicio" } } }`. A file may hold
only some languages or keys. An item whose `english` is no longer the current text is refused.

If the translations already say what the new English says, for example after fixing a typo or when
you edited them yourself:

```bash
pnpm run translate --accept
```

`locales.spec.ts` fails when a text is missing, lost a placeholder or was translated from an older
English text. `translated-english.json` holds a fingerprint of the English each translation was made
from; the command writes it, so do not edit it by hand. If it conflicts in a merge, keep either side
and run the command again.

## Wording

[`guide.md`](../packages/creator-hub/scripts/translate/guide.md) has the rules, the terms and the
tone of each language, and goes to the model with every request. To correct a translation, edit its
JSON file; if the mistake would come back, add a rule or a term to the guide too.

## Adding a language

1. Add it to `LANGUAGES` in `packages/creator-hub/shared/types/translation.ts`; the Language setting
   lists it from there.
2. Add its column to the terms and its line to the languages in `guide.md`.
3. Add it to `electronLanguages` in `packages/creator-hub/electron-builder.cjs`, or the packaged app
   leaves out the files Electron has for it.
4. Run `pnpm run translate`, which creates its JSON file, and export that file from
   `locales/index.ts`.
5. Run the app in the language at its minimum window size, and look for clipped text in the top bar
   and the Settings tabs.
