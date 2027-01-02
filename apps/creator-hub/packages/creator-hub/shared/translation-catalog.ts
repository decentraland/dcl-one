import { createHash } from 'node:crypto';

import { TYPE, parse, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';

/**
 * What the translate command (`scripts/translate/run.ts`) and the locale tests of the app and
 * of the scene editor know about the translation files. The app itself does not load this module.
 */

/** The texts of one language by the path of their key: `{ 'navbar.menu.home': 'Home' }`. */
export type Texts = Record<string, string>;
export type TextTree = { [key: string]: string | TextTree };

export function toTexts(tree: TextTree, prefix = ''): Texts {
  return Object.assign(
    {},
    ...Object.entries(tree).map(([key, value]) =>
      typeof value === 'string' ? { [prefix + key]: value } : toTexts(value, `${prefix}${key}.`),
    ),
  );
}

/** The tree of `english` with the texts of another language, in English order. */
export function toTree(english: TextTree, texts: Texts, prefix = ''): TextTree {
  const tree: TextTree = {};
  for (const [key, value] of Object.entries(english)) {
    if (typeof value !== 'string') tree[key] = toTree(value, texts, `${prefix}${key}.`);
    else if (prefix + key in texts) tree[key] = texts[prefix + key];
  }
  return tree;
}

/**
 * `translated-english.json`: the fingerprint of the English text each translation was made from. A
 * key has one for every language, or one per language while some still wait for the new text.
 */
export type TranslatedEnglish = Record<string, string | { [locale: string]: string }>;

export function recordedFor(
  recorded: TranslatedEnglish,
  key: string,
  locale: string,
): string | undefined {
  const entry = recorded[key];
  return typeof entry === 'object' ? entry[locale] : entry;
}

/** A short fingerprint of an English text. */
export function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

/** The keys whose English text is new or changed since `locale` was last translated. */
export function changedKeys(english: Texts, recorded: TranslatedEnglish, locale: string): string[] {
  return Object.keys(english).filter(
    key => recordedFor(recorded, key, locale) !== fingerprint(english[key]),
  );
}

/**
 * The placeholders and tags a message uses, by the parser react-intl uses: in
 * `{count, plural, one {scene} other {scenes}}` it is only `count`.
 */
export function argumentNames(message: string): string[] {
  const names = new Set<string>();

  const walk = (elements: MessageFormatElement[]) => {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      names.add(element.value);
      if (element.type === TYPE.tag) walk(element.children);
      if (element.type === TYPE.plural || element.type === TYPE.select) {
        for (const option of Object.values(element.options)) walk(option.value);
      }
    }
  };

  walk(parse(message));
  return [...names].sort();
}

/**
 * Why a translation cannot be used in place of the English text, or null when it can. A text that is
 * not an ICU message shows as it is written.
 */
export function translationProblem(
  english: string,
  translation: unknown,
  isMessage = true,
): string | null {
  if (typeof translation !== 'string' || (english.trim() && !translation.trim())) return 'no text';
  if (!isMessage) return null;
  try {
    const expected = argumentNames(english).join(', ');
    const actual = argumentNames(translation).join(', ');
    return expected === actual ? null : `placeholders are "${actual}", not "${expected}"`;
  } catch (error) {
    return `not a valid message: ${(error as Error).message}`;
  }
}

/** Characters that Simplified Chinese writes in another way. */
export const TRADITIONAL_CHINESE =
  /[個們來這時會對學國開關閉發現點選擇設為與資訊檔載儲權審構頁屬標籤語應無錯誤請輸從還經將產頭貼圖場動態長實際擁幫創專數據連網鏈結視覽編輯變啟項構單後邊幣錢號獲過運錄區塊級類稱組織處總體費賣買賺贊確認證讀寫聽說話給]/;
