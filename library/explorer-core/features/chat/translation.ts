// Chat translation, from the server unity-explorer uses: autotranslate-server, a LibreTranslate. Translations live for the session only: nothing here is stored with the DM history.

import { LANGUAGES } from '../../engine/generated'
import type { Setting } from '../../engine/protocol'
import { serviceUrl } from '@hud-host'
import { PREF, getPref, setPref } from '../../lib/prefs'
import { STYLE_TAG_PATTERN } from '../../engine/mention'
import { parseMessage } from './chatParse'

export function matchLanguage(tag: string): string | null {
  const t = tag.trim().toLowerCase()
  const exact = LANGUAGES.find((l) => l.code.toLowerCase() === t)
  if (exact != null) return exact.code
  const [base, ...rest] = t.split(/[-_]/)
  if (base === 'zh') return rest.some((r) => ['hant', 'tw', 'hk', 'mo'].includes(r)) ? 'zh-Hant' : 'zh-Hans'
  const alias: Record<string, string> = { no: 'nb', nn: 'nb', fil: 'tl', iw: 'he', in: 'id' }
  const code = alias[base] ?? base
  return LANGUAGES.find((l) => l.code === code)?.code ?? null
}

export function systemLanguage(tags: readonly string[] = navigator.languages ?? [navigator.language]): string {
  for (const tag of tags) {
    const code = matchLanguage(tag)
    if (code != null) return code
  }
  return 'en'
}

const LANGUAGE_SETTING = 'Language'

export function languageFromSettings(settings: readonly Setting[]): string {
  const setting = settings.find((s) => s.name === LANGUAGE_SETTING)
  const name = setting != null && setting.value > 0 ? setting.namedVariants[setting.value]?.name : undefined
  return LANGUAGES.find((l) => l.native === name)?.code ?? systemLanguage()
}

export function languageName(code: string): string {
  const match = LANGUAGES.find((l) => l.code === code) ?? LANGUAGES.find((l) => l.code === code.split('-')[0])
  if (match != null) return match.name
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}

const EMOJI_RUN = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}‍️⃣]+/gu
const LETTER = /\p{L}/u
const STYLE_TAG_RE = new RegExp(STYLE_TAG_PATTERN, 'g')

interface Part {
  value: string
  translate: boolean
}

function cut(text: string, kept: RegExp): Part[] {
  const parts: Part[] = []
  let last = 0
  for (const m of text.matchAll(kept)) {
    const i = m.index ?? 0
    if (i > last) parts.push({ value: text.slice(last, i), translate: true })
    parts.push({ value: m[0], translate: false })
    last = i + m[0].length
  }
  if (last < text.length) parts.push({ value: text.slice(last), translate: true })
  return parts
}

export function splitForTranslation(text: string): Part[] {
  const parts: Part[] = []
  for (const token of parseMessage(text)) {
    if (token.type !== 'text') {
      parts.push({ value: token.value, translate: false })
      continue
    }
    for (const part of cut(token.value, STYLE_TAG_RE)) parts.push(...(part.translate ? cut(part.value, EMOJI_RUN) : [part]))
  }
  return parts.map((p) => (p.translate && !LETTER.test(p.value) ? { ...p, translate: false } : p))
}

export function hasTranslatableText(text: string): boolean {
  return splitForTranslation(text).some((p) => p.translate)
}

export const TRANSLATE_URL = `${serviceUrl('autotranslate')}/translate`
const TIMEOUT_MS = 20_000

interface BatchResponse {
  translatedText: string[]
  detectedLanguage?: { language: string }[]
}

/** `text` in `target`, with the language it was detected in; null when there was nothing to translate or it is already in `target`. */
export async function translateText(text: string, target: string): Promise<{ text: string; from: string } | null> {
  const parts = splitForTranslation(text)
  const runs = parts.flatMap((p, i) => {
    if (!p.translate) return []
    const lead = /^\s*/.exec(p.value)?.[0] ?? ''
    const trail = /\s*$/.exec(p.value)?.[0] ?? ''
    return [{ i, lead, trail, core: p.value.slice(lead.length, p.value.length - trail.length) }]
  })
  if (runs.length === 0) return null

  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS)
  let body: BatchResponse
  try {
    const res = await fetch(TRANSLATE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: runs.map((r) => r.core), source: 'auto', target, format: 'text' }),
      signal: abort.signal
    })
    if (!res.ok) throw new Error(`translate: HTTP ${res.status}`)
    body = (await res.json()) as BatchResponse
  } finally {
    clearTimeout(timer)
  }
  const out = body.translatedText
  if (!Array.isArray(out) || out.length !== runs.length || out.some((t) => typeof t !== 'string')) {
    throw new Error('translate: malformed answer')
  }

  const weight = new Map<string, number>()
  runs.forEach((r, k) => {
    const lang = body.detectedLanguage?.[k]?.language
    if (lang) weight.set(lang, (weight.get(lang) ?? 0) + r.core.length)
  })
  const from = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
  if (from !== '' && from.split('-')[0] === target.split('-')[0]) return null

  const values = parts.map((p) => p.value)
  runs.forEach((r, k) => {
    values[r.i] = r.lead + out[k] + r.trail
  })
  const translated = values.join('')
  return translated === text ? null : { text: translated, from }
}

export interface TranslationPrefs {
  language: string
  autoDefault: boolean
  channels: Readonly<Record<string, boolean>>
}

let prefs: TranslationPrefs | null = null
const listeners = new Set<() => void>()

function readPrefs(): TranslationPrefs {
  let channels: Record<string, boolean> = {}
  try {
    const parsed: unknown = JSON.parse(getPref(PREF.chatAutoTranslateChannels) ?? '{}')
    if (parsed != null && typeof parsed === 'object') {
      channels = Object.fromEntries(Object.entries(parsed).filter((e): e is [string, boolean] => typeof e[1] === 'boolean'))
    }
  } catch {}
  return {
    language: systemLanguage(),
    autoDefault: getPref(PREF.chatAutoTranslateDefault) === 'true',
    channels
  }
}

export function translationPrefs(): TranslationPrefs {
  // read on first use: the stored values are only loaded when the HUD is about to render
  prefs ??= readPrefs()
  return prefs
}

function updatePrefs(next: TranslationPrefs): void {
  prefs = next
  listeners.forEach((l) => l())
}

export function subscribeTranslationPrefs(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function applyLanguageSetting(settings: readonly Setting[]): void {
  const language = languageFromSettings(settings)
  if (language !== translationPrefs().language) updatePrefs({ ...translationPrefs(), language })
}

export function setAutoTranslateDefault(on: boolean): void {
  setPref(PREF.chatAutoTranslateDefault, String(on))
  updatePrefs({ ...translationPrefs(), autoDefault: on })
}

export function autoTranslates(p: TranslationPrefs, channel: string): boolean {
  return p.channels[channel] ?? p.autoDefault
}

export function setAutoTranslate(channel: string, on: boolean): void {
  const channels = { ...translationPrefs().channels, [channel]: on }
  setPref(PREF.chatAutoTranslateChannels, JSON.stringify(channels))
  updatePrefs({ ...translationPrefs(), channels })
}

export function clearAutoTranslate(channel?: string): void {
  const channels = channel == null ? {} : Object.fromEntries(Object.entries(translationPrefs().channels).filter(([c]) => c !== channel))
  setPref(PREF.chatAutoTranslateChannels, JSON.stringify(channels))
  updatePrefs({ ...translationPrefs(), channels })
}

export type Translation =
  | { status: 'pending' }
  | { status: 'done'; text: string; from: string; showOriginal: boolean }
  | { status: 'same'; manual: boolean; to: string }
  | { status: 'failed'; manual: boolean }

const MAX_ENTRIES = 500
const MAX_IN_FLIGHT = 4
const MAX_QUEUED = 30
// After this many failures in a row, auto-translation pauses for a while rather than send every new message to a server that isn't answering.
const FAILURES_TO_PAUSE = 3
const PAUSE_MS = 60_000

const entries = new Map<string, Translation>()
const entryListeners = new Set<() => void>()
let version = 0
const queue: { key: string; run: () => Promise<void> }[] = []
let inFlight = 0
let failures = 0
let pausedUntil = 0

function entryKey(id: string, target: string): string {
  return `${target}|${id}`
}

function setEntry(key: string, entry: Translation | null): void {
  if (entry == null) entries.delete(key)
  else {
    entries.delete(key)
    entries.set(key, entry)
    if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value as string)
  }
  version++
  entryListeners.forEach((l) => l())
}

function pump(): void {
  while (inFlight < MAX_IN_FLIGHT && queue.length > 0) {
    const job = queue.shift()!
    inFlight++
    void job.run().finally(() => {
      inFlight--
      pump()
    })
  }
}

export function subscribeTranslations(listener: () => void): () => void {
  entryListeners.add(listener)
  return () => entryListeners.delete(listener)
}

export function translationsVersion(): number {
  return version
}

export function getTranslation(id: string, target: string): Translation | undefined {
  return entries.get(entryKey(id, target))
}

/** Translate a message into `target`. `id` names it across renders. A message already translated or on its way is left alone; one that failed is retried only by hand. */
export function requestTranslation(id: string, text: string, target: string, manual: boolean): void {
  const key = entryKey(id, target)
  const existing = entries.get(key)
  if (existing != null && (existing.status !== 'failed' || !manual)) return
  if (!manual && Date.now() < pausedUntil) return
  setEntry(key, { status: 'pending' })
  queue.push({
    key,
    run: async () => {
      try {
        const result = await translateText(text, target)
        failures = 0
        setEntry(key, result == null ? { status: 'same', manual, to: target } : { status: 'done', ...result, showOriginal: false })
      } catch (e) {
        console.warn('[translate]', e)
        if (++failures >= FAILURES_TO_PAUSE) {
          failures = 0
          pausedUntil = Date.now() + PAUSE_MS
        }
        setEntry(key, { status: 'failed', manual })
      }
    }
  })
  while (queue.length > MAX_QUEUED) setEntry(queue.shift()!.key, null)
  pump()
}

export function showOriginal(id: string, target: string, original: boolean): void {
  const key = entryKey(id, target)
  const entry = entries.get(key)
  if (entry?.status !== 'done' || entry.showOriginal === original) return
  setEntry(key, { ...entry, showOriginal: original })
}

export function resetTranslations(): void {
  entries.clear()
  queue.length = 0
  failures = 0
  pausedUntil = 0
  prefs = null
  version++
}
