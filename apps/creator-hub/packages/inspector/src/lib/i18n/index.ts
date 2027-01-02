import { Children, type ReactNode } from 'react';
import { IntlMessageFormat, type FormatXMLElementFn } from 'intl-messageformat';

import { getConfig } from '../logic/config';
import * as catalogs from './locales';

export { msg } from './msg';

type Value = string | number | boolean | Date | null | undefined;
type RichValue = ReactNode | FormatXMLElementFn<ReactNode, ReactNode>;

/**
 * The language of the editor, English for one it does not have. The host sets it with the page's URL and loads the page again to
 * change it, so a text of a module constant is safe: it is made once, in the right language.
 */
export const locale = getConfig().locale in catalogs ? getConfig().locale : 'en';

const translations: Record<string, string> = { en: {}, ...catalogs }[locale]!;

const formatters = new Map<string, IntlMessageFormat>();

/** `Weight##thickness of a border` tells the translations of one word apart. English shows `Weight`. */
const inEnglish = (english: string) => english.replace(/##.*$/, '');

function formatter(english: string): IntlMessageFormat {
  let format = formatters.get(english);
  if (!format) {
    const translation = translations[english];
    format = new IntlMessageFormat(translation ?? inEnglish(english), translation ? locale : 'en');
    formatters.set(english, format);
  }
  return format;
}

/**
 * The text in the editor's language. The English text is the key, so it stays readable in the code,
 * and a changed text asks for a new translation. `values` fill an ICU message:
 * `t('{count, plural, one {# item} other {# items}}', { count })`.
 *
 * Pass a literal: `scripts/ui-texts.ts` reads the texts to translate from the source.
 */
export function t(english: string, values?: Record<string, Value>): string {
  if (!values) return translations[english] ?? inEnglish(english);
  return String(formatter(english).format(values));
}

/** `t` for a text with elements in it: `tRich('Read <b>this</b>', { b: text => <b>{text}</b> })`. */
export function tRich(english: string, values: Record<string, RichValue>): ReactNode {
  const parts = formatter(english).format<ReactNode>(
    values as Record<string, ReactNode | FormatXMLElementFn<ReactNode>>,
  );
  return Array.isArray(parts) ? Children.toArray(parts) : parts;
}

/**
 * A label inside a sentence: "Oak forest" is "oak forest" there. German nouns keep their capital.
 */
export const inSentence = (label: string): string =>
  locale === 'de' ? label : label.toLocaleLowerCase(locale);

/** "A, B, and C" and "A, B, or C", in the editor's language. */
export const allOf = new Intl.ListFormat(locale, { type: 'conjunction' });
export const anyOf = new Intl.ListFormat(locale, { type: 'disjunction' });
