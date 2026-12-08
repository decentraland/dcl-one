
import { siteUrl } from '@hud-host'
import { isAddress } from '@explorer-core/lib/identity'
import type { Profile } from '@explorer-core/engine/protocol'

export function inviteLink(profile: Pick<Profile, 'address' | 'isGuest'> | null): string | undefined {
  if (profile == null || profile.isGuest !== false || !isAddress(profile.address)) return undefined
  return siteUrl(`/invite/${profile.address}`)
}
