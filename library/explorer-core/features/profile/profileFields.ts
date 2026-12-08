// The about-me fields in one table: the passport renders them read-only, the edit form builds its controls, and the tests assert against it.

import type { ProfileInfo } from '../../engine/protocol'

export type FieldKind = 'text' | 'select' | 'date'

export interface ProfileField {
  key: keyof ProfileInfo
  label: string
  kind: FieldKind
}

export const PROFILE_FIELDS: ProfileField[] = [
  { key: 'gender', label: 'Gender', kind: 'select' },
  { key: 'birthdate', label: 'Birth Date', kind: 'date' },
  { key: 'pronouns', label: 'Pronouns', kind: 'select' },
  { key: 'relationship', label: 'Relationship Status', kind: 'select' },
  { key: 'sexualOrientation', label: 'Sexual Orientation', kind: 'select' },
  { key: 'language', label: 'Language', kind: 'select' },
  { key: 'country', label: 'Country', kind: 'select' },
  { key: 'profession', label: 'Profession', kind: 'text' },
  { key: 'employment', label: 'Employment Status', kind: 'select' },
  { key: 'hobby', label: 'Favorite Hobby', kind: 'text' },
  { key: 'realName', label: 'Real Name', kind: 'text' }
]

// Limits matched to unity-explorer, so a profile edits the same in both clients.
export const DESCRIPTION_MAX = 400
export const LINK_TITLE_MAX = 15
export const MAX_LINKS = 5
export const NAME_MAX = 15

/** Unclaimed names are alphanumeric only; a claimed name comes from the owned list and is not checked. */
export const NAME_PATTERN = /^[a-zA-Z0-9]{1,15}$/

export const isValidName = (name: string): boolean => NAME_PATTERN.test(name)

/** Links must be http(s): the passport renders them as anchors, and a `javascript:` URL must never render. */
export function isValidLinkUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
