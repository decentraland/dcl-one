
import type { Profile, ProfileInfo, SaveProfileRequest } from './protocol'

/** What the protocol appends to a non-claimed name: `#` and the last four characters of the address (the engine builds nametags the same way, `crates/avatar`); empty without an address. */
export const addressSuffix = (address: string): string => (address === '' ? '' : `#${address.slice(-4)}`)

export function applyProfileEdit(profile: Profile, edit: Omit<SaveProfileRequest, 'kind'>, ownedNames: readonly string[]): Profile {
  const next = { ...profile }
  if (edit.name) {
    const name = edit.name
    const claimed = ownedNames.some((n) => n.toLowerCase() === name.toLowerCase())
    next.name = claimed ? name : `${name}${addressSuffix(profile.address)}`
    next.hasClaimedName = claimed
  }
  if (edit.description !== undefined) next.description = edit.description.trim() || undefined
  if (edit.links !== undefined) next.links = edit.links.length > 0 ? edit.links : undefined
  const changes = edit.infoPatch ?? edit.info
  if (changes !== undefined) {
    const info: ProfileInfo = edit.infoPatch !== undefined ? { ...profile.info } : {}
    for (const [key, value] of Object.entries(changes) as [keyof ProfileInfo, string | undefined][]) {
      if (value === '') delete info[key]
      else if (value !== undefined) info[key] = value
    }
    next.info = Object.keys(info).length > 0 ? info : undefined
  }
  if (edit.nameColor !== undefined) next.nameColor = edit.nameColor
  return next
}
