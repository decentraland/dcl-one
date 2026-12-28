import { createContext, Fragment, useContext, useEffect, useState, type ReactNode } from 'react'
import type { SitesLocale } from '@dcl/one-ui'
import type { Locale as DateLocale } from 'date-fns'
import { enUS } from 'date-fns/locale/en-US'
import { flattenMessages, type NestedMessages } from '../messages'
import { captureError } from '../monitoring'
import en from './en.json'
import { createFormatter, type FormatValue } from './format'

type PlainValues = Record<string, string | number | ((chunks: string[]) => string)>
type RichValues = Record<string, ReactNode | ((chunks: ReactNode[]) => ReactNode)>
type Translate = (id: string, values?: PlainValues) => string
type TranslateRich = (id: string, values: RichValues) => ReactNode

function createTranslation(locale: SitesLocale, nested: NestedMessages, dateLocale: DateLocale) {
  const messages = flattenMessages(nested)
  const formatParts = createFormatter(locale)

  const t: Translate = (id, values) => {
    const message = messages[id]
    return message === undefined ? id : formatParts(message, values as Record<string, FormatValue>).join('')
  }

  const rich: TranslateRich = (id, values) => {
    const message = messages[id]
    if (message === undefined) return id
    const parts = formatParts(message, values as Record<string, FormatValue>) as ReactNode[]
    return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>)
  }

  const intl = {
    locale,
    /** For the date pickers. */
    dateLocale,
    formatMessage: ({ id }: { id: string }, values?: RichValues): ReactNode => (values ? rich(id, values) : t(id)),
    formatNumber: (value: number | bigint, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(locale, options).format(value),
    formatDate: (value: number | string | Date, options?: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(locale, options).format(new Date(value))
  }

  return { t, rich, intl }
}

type Translation = ReturnType<typeof createTranslation>

const english = createTranslation('en', en, enUS)

const FILES: Record<Exclude<SitesLocale, 'en'>, () => Promise<[{ default: NestedMessages }, DateLocale]>> = {
  es: () => Promise.all([import('./es.json'), import('date-fns/locale/es').then(m => m.es)]),
  fr: () => Promise.all([import('./fr.json'), import('date-fns/locale/fr').then(m => m.fr)]),
  zh: () => Promise.all([import('./zh.json'), import('date-fns/locale/zh-CN').then(m => m.zhCN)]),
  ko: () => Promise.all([import('./ko.json'), import('date-fns/locale/ko').then(m => m.ko)]),
  ja: () => Promise.all([import('./ja.json'), import('date-fns/locale/ja').then(m => m.ja)])
}

const loaded = new Map<SitesLocale, Translation>([['en', english]])

/** The language's texts, or the English ones when its file can't be loaded. */
async function loadTranslation(locale: SitesLocale): Promise<Translation> {
  const ready = loaded.get(locale)
  if (ready || locale === 'en') return ready ?? english
  try {
    const [messages, dateLocale] = await FILES[locale]()
    const translation = createTranslation(locale, messages.default, dateLocale)
    loaded.set(locale, translation)
    return translation
  } catch (error) {
    captureError(error, { flow: 'load_translation', locale })
    return english
  }
}

const TranslationContext = createContext<Translation>(english)

type ProviderProps = {
  locale?: SitesLocale
  /** Shown until the first language is loaded. A later change keeps the page as it is until the new one is ready. */
  fallback?: ReactNode
  children: ReactNode
}

const TranslationProvider = ({ locale = 'en', fallback = null, children }: ProviderProps) => {
  const [translation, setTranslation] = useState(() => loaded.get(locale))
  useEffect(() => {
    let current = true
    void loadTranslation(locale).then(next => {
      if (current) setTranslation(next)
    })
    return () => {
      current = false
    }
  }, [locale])
  if (!translation) return fallback
  return <TranslationContext.Provider value={translation}>{children}</TranslationContext.Provider>
}

/** `t` and `rich` stay the same functions until the language changes, so they can sit in hook dependency arrays. */
const useTranslation = (): { t: Translate; rich: TranslateRich } => useContext(TranslationContext)

const useIntl = () => useContext(TranslationContext).intl

/** A message in English whatever the page's language, for values that are stored or sent. */
const englishMessage: Translate = english.t

export { TranslationProvider, englishMessage, useIntl, useTranslation, type Translate, type TranslateRich }
