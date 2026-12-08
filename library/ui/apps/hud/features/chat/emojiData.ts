
import data from './emojis_complete.json'
import { getPref, PREF, setPref } from '@explorer-core/lib/prefs'

export interface Emoji {
  code: string
  emoji: string
  expression: string
  category: string
  subcategory: string
}

interface RawCategory {
  name: string
}

const ALL = data.emojis as Emoji[]

export interface EmojiGroup {
  name: string
  emojis: Emoji[]
}

const FACE_ORDER =
  '😀 😃 😄 😁 😆 😅 😂 🤣 😭 😉 😗 😙 😚 😘 🥰 😍 🤩 🥳 🫠 🙃 🙂 🥲 🥹 😊 ☺️ 😌 😏 😴 😪 🤤 😋 😛 😝 😜 🤪 🥴 😔 🥺 😬 😑 😐 😶 🫥 🤐 🫡 🤔 🤫 🫢 🤭 🥱 🤗 🫣 😱 🤨 🧐 😒 🙄 😮‍💨 😤 😠 😡 🤬 😞 😓 😟 😥 😢 ☹️ 🙁 🫤 😕 😰 😨 😧 😦 😮 😯 😲 😳 🤯 😖 😣 😩 😫 😵 😵‍💫 😶‍🌫️ 🫨 🥶 🥵 🤢 🤮 😷 🤒 🤕 🤧 🤥 😇 🤠 🤑 🤓 😎 🥸 🤡'.split(
    ' '
  )
const FACE_RANK = new Map(FACE_ORDER.map((glyph, i) => [glyph, i]))
const rank = (e: Emoji): number => FACE_RANK.get(e.emoji) ?? FACE_ORDER.length

export const EMOJI_GROUPS: EmojiGroup[] = (data.categories as RawCategory[]).map((c) => ({
  name: c.name,
  emojis: ALL.filter((e) => e.category === c.name).sort((x, y) => rank(x) - rank(y))
}))

export const EMOJI_BY_CODE: Map<string, Emoji> = new Map(ALL.map((e) => [e.code, e]))
export const EMOJI_BY_GLYPH: Map<string, Emoji> = new Map(ALL.map((e) => [e.emoji, e]))

export const QUICK_REACTIONS = ['\u2665\ufe0f', '\u{1f44f}', '\u{1f44d}', '\u{1f44e}', '\u{1f923}', '\u{1f525}', '\u{1f622}']

const RECENTS_MAX = 18

export function loadRecents(): string[] {
  try {
    const v = JSON.parse(getPref(PREF.emojiRecents) ?? '[]')
    return Array.isArray(v) ? (v as string[]) : []
  } catch {
    return []
  }
}

export function pushRecent(code: string): string[] {
  const next = [code, ...loadRecents().filter((c) => c !== code)].slice(0, RECENTS_MAX)
  setPref(PREF.emojiRecents, JSON.stringify(next))
  return next
}

export function searchByShortcode(query: string, limit = 8): Emoji[] {
  const q = query.toLowerCase().replace(/^:/, '')
  if (!q) return []
  const starts: Emoji[] = []
  const contains: Emoji[] = []
  for (const e of ALL) {
    const name = e.expression.slice(1, -1)
    if (name.startsWith(q)) starts.push(e)
    else if (name.includes(q)) contains.push(e)
    if (starts.length >= limit) break
  }
  return [...starts, ...contains].slice(0, limit)
}
