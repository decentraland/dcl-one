/** The languages of the app: `name` as its own speakers write it, `tag` for number and date formats. */
export const LANGUAGES = {
  de: { name: 'Deutsch', tag: 'de-DE' },
  en: { name: 'English', tag: 'en-EN' },
  es: { name: 'Español', tag: 'es-ES' },
  fr: { name: 'Français', tag: 'fr-FR' },
  it: { name: 'Italiano', tag: 'it-IT' },
  pt: { name: 'Português (Brasil)', tag: 'pt-BR' },
  zh: { name: '中文', tag: 'zh-CN' },
  ja: { name: '日本語', tag: 'ja-JP' },
  ko: { name: '한국어', tag: 'ko-KR' },
} as const;

export type Locale = keyof typeof LANGUAGES;

export const LOCALES = Object.keys(LANGUAGES) as Locale[];

export const DEFAULT_LOCALE: Locale = 'en';

/** The locale a stored setting or a window URL names, or English when it names none the app has. */
export function toLocale(value: unknown): Locale {
  return LOCALES.find(locale => locale === value) ?? DEFAULT_LOCALE;
}
