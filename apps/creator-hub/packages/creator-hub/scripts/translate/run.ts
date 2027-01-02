// Keeps the translations of the Creator Hub and of its scene editor up to date with the English texts. See docs/translations.md.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import Anthropic from '@anthropic-ai/sdk';

import { uiTexts } from '../../../inspector/scripts/ui-texts.ts';
import {
  changedKeys,
  fingerprint,
  recordedFor,
  toTexts,
  toTree,
  translationProblem,
  type Texts,
  type TranslatedEnglish,
  type TextTree,
} from '../../shared/translation-catalog.ts';
import { DEFAULT_LOCALE, LANGUAGES, LOCALES, type Locale } from '../../shared/types/translation.ts';

const MODEL = 'claude-opus-5-6';
const TEXTS_PER_REQUEST = 80;

/** What a language still needs: the English text, and its translation from before the change. */
type Pending = Record<string, { english: string; previous?: string; shownIn?: string }>;
/** The file of `--export` with a `translation` in each item. It may hold only some languages. */
type ImportFile = Partial<
  Record<Locale, Record<string, { english: string; translation?: string }>>
>;

const root = join(import.meta.dirname, '../..');
const localesDir = join(root, 'renderer/src/modules/store/translation/locales');
const recordFile = join(localesDir, 'translated-english.json');
const localeFile = (locale: Locale) => join(localesDir, `${locale}.json`);

const read = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8'));
const write = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

const { values: options } = parseArgs({
  options: {
    export: { type: 'string' },
    import: { type: 'string' },
    accept: { type: 'boolean' },
  },
});

const englishTree = read<TextTree>(localeFile(DEFAULT_LOCALE));
const english = toTexts(englishTree);
const recorded: TranslatedEnglish = existsSync(recordFile) ? read(recordFile) : {};

// The scene editor has its texts in its code. The English text is the key, so a changed text is a
// new key and needs no fingerprint.
const editorTexts = uiTexts().texts;
const editorDir = join(root, '../inspector/src/lib/i18n/locales');
const editorFile = (locale: Locale) => join(editorDir, `${locale}.json`);

const translated = LOCALES.filter(locale => locale !== DEFAULT_LOCALE);
const readTexts = (file: string): Texts => (existsSync(file) ? toTexts(read<TextTree>(file)) : {});
const texts = new Map(translated.map(locale => [locale, readTexts(localeFile(locale))]));
const editor = new Map<Locale, Texts>(
  translated.map(locale => {
    const file = editorFile(locale);
    return [locale, existsSync(file) ? read<Texts>(file) : {}];
  }),
);
const pending = new Map<Locale, Pending>(
  translated.map(locale => {
    const current = texts.get(locale)!;
    const changed = new Set(changedKeys(english, recorded, locale));
    const keys = Object.keys(english).filter(
      key => changed.has(key) || translationProblem(english[key], current[key]) !== null,
    );
    const waiting: Pending = {};
    for (const key of keys) waiting[key] = { english: english[key], previous: current[key] };
    const inEditor = editor.get(locale)!;
    for (const [text, { places, formatted }] of editorTexts) {
      if (translationProblem(text, inEditor[text], formatted) === null) continue;
      waiting[text] = { english: text, previous: inEditor[text], shownIn: places[0].file };
    }
    return [locale, waiting];
  }),
);
const count = [...pending.values()].reduce((sum, keys) => sum + Object.keys(keys).length, 0);

/** Takes the good translations among `keys` of one language and returns what is wrong with the others. */
function take(
  locale: Locale,
  translations: Texts,
  keys = Object.keys(pending.get(locale)!),
): Texts {
  const waiting = pending.get(locale)!;
  const problems: Texts = {};
  for (const key of keys) {
    const editorText = editorTexts.get(key);
    const problem = translationProblem(
      waiting[key].english,
      translations[key],
      editorText?.formatted,
    );
    if (problem) {
      problems[key] = problem;
    } else {
      (editorText ? editor : texts).get(locale)![key] = translations[key];
      delete waiting[key];
    }
  }
  return problems;
}

/**
 * Writes the translation files, and for each language the English its translations were made from. A
 * run that stops half way leaves the rest to the next run and the test failing.
 */
function save() {
  for (const locale of translated) {
    write(localeFile(locale), toTree(englishTree, texts.get(locale)!));
    const known = editor.get(locale)!;
    const current = [...editorTexts.keys()].filter(text => text in known).sort();
    write(editorFile(locale), Object.fromEntries(current.map(text => [text, known[text]])));
  }
  const next: TranslatedEnglish = {};
  for (const key of Object.keys(english)) {
    const waiting = translated.filter(locale => key in pending.get(locale)!);
    if (waiting.length === 0) {
      next[key] = fingerprint(english[key]);
      continue;
    }
    const perLocale = Object.fromEntries(
      translated
        .map(locale => [
          locale,
          waiting.includes(locale) ? recordedFor(recorded, key, locale) : fingerprint(english[key]),
        ])
        .filter(([, print]) => print),
    );
    if (Object.keys(perLocale).length > 0) next[key] = perLocale;
  }
  write(recordFile, next);
}

async function translate(client: Anthropic, locale: Locale, batch: Pending, problems: Texts) {
  const guide = readFileSync(join(import.meta.dirname, 'guide.md'), 'utf8');
  const items = Object.entries(batch).map(([key, item]) => ({
    key,
    ...item,
    rejected: problems[key],
  }));
  const message = await client.beta.messages
    .stream({
      model: MODEL,
      max_tokens: 64000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: {
        effort: 'medium',
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: {
              translations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { key: { type: 'string' }, text: { type: 'string' } },
                  required: ['key', 'text'],
                  additionalProperties: false,
                },
              },
            },
            required: ['translations'],
            additionalProperties: false,
          },
        },
      },
      system: guide,
      messages: [
        {
          role: 'user',
          content:
            `Translate the \`english\` text of every item to ${LANGUAGES[locale].name} (${LANGUAGES[locale].tag}). ` +
            'Return one translation per key. `previous` is the translation of an older English text: keep its ' +
            'wording where it still fits. `shownIn` is the source file that shows a text of the scene editor. `rejected` says why your last translation could not be used.\n\n' +
            JSON.stringify(items, null, 1),
        },
      ],
    })
    .finalMessage();

  if (message.stop_reason !== 'end_turn') {
    throw new Error(`${locale}: the model stopped early (${message.stop_reason})`);
  }
  const json = message.content.map(block => (block.type === 'text' ? block.text : '')).join('');
  const { translations } = JSON.parse(json) as { translations: { key: string; text: string }[] };
  return Object.fromEntries(translations.map(({ key, text }) => [key, text]));
}

async function translateAll() {
  const client = new Anthropic();
  const failures: string[] = [];

  await Promise.all(
    translated
      .map(async locale => {
        let problems: Texts = {};
        // The second round asks again for the texts the first one got wrong.
        for (let round = 0; round < 2; round++) {
          const entries = Object.entries(pending.get(locale)!);
          const rejected: Texts = {};
          for (let i = 0; i < entries.length; i += TEXTS_PER_REQUEST) {
            const batch = Object.fromEntries(entries.slice(i, i + TEXTS_PER_REQUEST));
            // Taken at once, so a later request that fails does not lose it.
            const found = await translate(client, locale, batch, problems);
            Object.assign(rejected, take(locale, found, Object.keys(batch)));
            console.log(
              `${locale}: ${Math.min(i + TEXTS_PER_REQUEST, entries.length)}/${entries.length}`,
            );
          }
          problems = rejected;
        }
        failures.push(...describe(locale, problems));
      })
      .map((work, index) =>
        work.catch(error => failures.push(`${translated[index]}: ${(error as Error).message}`)),
      ),
  );
  return failures;
}

/** Takes the translations of a file, except those of an English text that has changed since. */
function takeFile(locale: Locale, file: ImportFile): string[] {
  const waiting = pending.get(locale)!;
  const entries = Object.entries(file[locale]!).filter(([key]) => key in waiting);
  const current = entries.filter(([key, item]) => item.english === waiting[key].english);
  const stale = entries.filter(([key, item]) => item.english !== waiting[key].english);
  const problems = take(
    locale,
    Object.fromEntries(current.map(([key, item]) => [key, item.translation])) as Texts,
    current.map(([key]) => key),
  );
  for (const [key] of stale) problems[key] = 'the English text changed since the export';
  return describe(locale, problems);
}

const describe = (locale: Locale, problems: Texts) =>
  Object.entries(problems).map(([key, problem]) => `${locale} ${key}: ${problem}`);

function finish(failures: string[]) {
  save();
  if (failures.length > 0) {
    console.error(`Not translated:\n${failures.join('\n')}`);
    process.exitCode = 1;
    return;
  }
  const waiting = translated.filter(locale => Object.keys(pending.get(locale)!).length > 0);
  console.log(
    waiting.length === 0
      ? 'Every translation is up to date.'
      : `Saved. Still to translate: ${waiting.join(', ')}.`,
  );
}

if (options.export) {
  write(options.export, Object.fromEntries(pending));
  console.log(`Wrote ${count} texts to translate to ${options.export}.`);
} else if (options.import) {
  const file = read<ImportFile>(options.import);
  finish(translated.filter(locale => locale in file).flatMap(locale => takeFile(locale, file)));
} else if (options.accept) {
  // The current translations still say what the English says, for example after a typo fix.
  finish(
    translated.flatMap(locale =>
      describe(locale, take(locale, { ...editor.get(locale)!, ...texts.get(locale)! })),
    ),
  );
} else {
  finish(count === 0 ? [] : await translateAll());
}
