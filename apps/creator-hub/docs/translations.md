# Translations

The Creator Hub and its scene editor have the same languages, and one command keeps both up to date.

- **Creator Hub:** the texts live in `packages/creator-hub/renderer/src/modules/store/translation/locales`, one JSON file per language. English (`en.json`) is the source; write and change texts there.
- **Scene editor** (`packages/inspector`): the English texts are in the code, inside `t()`, and are the keys of the translations in `src/lib/i18n/locales`, one JSON file per other language. The Creator Hub passes the language in the editor's URL (`?locale=es`); picking another one reloads the editor.

What a scene contains stays as it is: names of entities, assets and smart items, and texts of smart items. The editor writes English names into a scene, whatever its language.

## Texts in the scene editor

```tsx
import { t, tRich } from '../../lib/i18n';

t('Save');
t('Delete {name}', { name });
t('{count, plural, one {# item} other {# items}}', { count });
tRich('Drop a <b>model</b> here', { b: text => <strong>{text}</strong> });
```

- Write a whole sentence as one text with placeholders. Pieces joined in code cannot be translated: other languages order words differently.
- When one English word needs two translations, say which meaning it has after `##`: `t('Weight##thickness of a border')` shows `Weight` in English.
- Values make the text an [ICU message](https://formatjs.github.io/docs/core-concepts/icu-syntax/), where an apostrophe right before `{` or `<` escapes it. Write `''{name}''` to quote a value.
- The Node bundle and the workers cannot load translations. Code they use marks a text with `msg()` from `lib/i18n/msg`, and the component that shows it calls `t()`.
- `src/lib/i18n/locales.spec.ts` fails on a text of the UI outside `t()`. When it finds one that users never read, or that goes into the scene, write `// untranslated: <why>` above it. The rules of the search are in `scripts/ui-texts.ts`.

## After changing English texts

Run in `packages/creator-hub`, then review the diff and commit it with your change:

```bash
pnpm run translate
```

It translates only the texts that are new or whose English changed, in every language, removes the ones English no longer has, and checks that placeholders and tags survived. It calls the Claude API with your own account: sign in with `ant auth login`, or set `ANTHROPIC_API_KEY` ([`ant` CLI](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart)).

Without API access, translate by hand or with a coding agent:

```bash
pnpm run translate --export pending.json
pnpm run translate --import translated.json
```

The export lists, for each language, the English text of each key and its previous translation. Add a `translation` to each item and import the file: `{ "es": { "navbar.menu.home": { "english": "Home", "translation": "Inicio" }, "Save": { "english": "Save", "translation": "Guardar" } } }`. A file may hold only some languages or keys. An item whose `english` is no longer the current text is refused.

If the translations already say what the new English says, for example after fixing a typo or when you edited them yourself:

```bash
pnpm run translate --accept
```

A `locales.spec.ts` in each package fails when a text is missing, lost a placeholder or was translated from an older English text. In the scene editor a changed English text is a new key, so it counts as missing. In the Creator Hub `translated-english.json` holds a fingerprint of the English each translation was made from; the command writes it, so do not edit it by hand. If it conflicts in a merge, keep either side and run the command again.

## Wording

[`guide.md`](../packages/creator-hub/scripts/translate/guide.md) has the rules, the terms and the tone of each language, and goes to the model with every request. To correct a translation, edit its JSON file; if the mistake would come back, add a rule or a term to the guide too.

## Adding a language

1. Add it to `LANGUAGES` in `packages/creator-hub/shared/types/translation.ts`; the Language setting lists it from there.
2. Add its column to the terms and its line to the languages in `guide.md`.
3. Add it to `electronLanguages` in `packages/creator-hub/electron-builder.cjs`, or the packaged app leaves out the files Electron has for it.
4. Run `pnpm run translate`, which creates its two JSON files, and export each from the `index.ts` beside it.
5. Run the app in the language at its minimum window size, and look for clipped text in the top bar, the Settings tabs and the scene editor's panels.
