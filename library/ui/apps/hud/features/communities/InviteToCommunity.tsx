
import { useEffect } from 'react'
import type { ContextMenuItem } from '../../design'
import { useSession } from '../session/SessionContext'

const INVITE_TO_COMMUNITY = 'Invite to Community'

function InviteToCommunityIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">
      <circle cx="8" cy="9" r="2.6" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="15" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.7" />
      <path d="M3 18c0-2.6 2.2-4.2 5-4.2s5 1.6 5 4.2M13.5 13.2c.5-.1 1-.2 1.5-.2 1.4 0 2.6.4 3.4 1.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      <path d="M19 16v5M16.5 18.5h5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}

function closingFirst(items: ContextMenuItem[], close: () => void): ContextMenuItem[] {
  return items.map((it) => ('onClick' in it && it.onClick != null ? { ...it, onClick: () => { close(); it.onClick?.() } } : it))
}

export function offersInvite(isSelf: boolean, context?: 'default' | 'friend' | 'request' | 'blocked' | 'community'): boolean {
  return !isSelf && context !== 'request' && context !== 'blocked'
}

export function inviteSubmenuItem(items: ContextMenuItem[], close: () => void): Extract<ContextMenuItem, { kind?: 'item' | 'submenu' }> | null {
  if (items.length === 0) return null
  return { kind: 'submenu', label: INVITE_TO_COMMUNITY, icon: <InviteToCommunityIcon />, items: closingFirst(items, close) }
}

export function useInviteToCommunityItems(address: string, enabled: boolean): ContextMenuItem[] {
  const { communities, profile } = useSession()
  const { loadInvitable, invite } = communities
  const guest = profile.data?.isGuest !== false
  const read = enabled && !guest && address !== ''
  useEffect(() => {
    if (read) loadInvitable(address)
  }, [read, address, loadInvitable])
  const list = read && communities.invitable?.address === address ? communities.invitable.communities : []
  return list.map((c) => ({ label: c.name, onClick: () => invite(c.id, address) }))
}
