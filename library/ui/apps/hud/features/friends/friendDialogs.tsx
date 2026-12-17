// Confirmations shared by the friends panel, the profile card and the passport, worded like the
// reference client.
import { showConfirm, showConfirmation } from '../../design'
import { siteUrl } from '@hud-host'
import { openExternal, type OpenExternalUrl } from '../gallery/reelActions'
import { knownUserColor } from '../session/profileStore'
import reportImage from '../../assets/confirmation/report.png'

export interface DialogUser {
  address: string
  name: string
  picture?: string
}

export function confirmUnfriend(user: DialogUser): Promise<boolean> {
  return showConfirmation({
    text: `Are you sure you want to unfriend ${user.name}?`,
    user: { name: user.name, picture: user.picture, color: knownUserColor(user.address, user.name) },
    cancelLabel: 'Cancel',
    confirmLabel: 'Unfriend'
  })
}

export function confirmBlock(name: string): Promise<boolean> {
  return showConfirm({
    title: `Are you sure you want to block ${name}?`,
    body: 'If you block someone in Decentraland, you will no longer see their avatar in-world, and you will not be able to send friend requests or messages to each other. You will also not see each other’s names or messages in public chats.',
    confirmLabel: 'BLOCK'
  })
}

export function confirmUnblock(name: string): Promise<boolean> {
  return showConfirm({
    title: `Are you sure you want to unblock ${name}?`,
    body: 'If you unblock someone, you will see their avatar in-world, and you will be able to send friend requests and messages to each other in public or private chats.',
    confirmLabel: 'UNBLOCK'
  })
}

/** Confirm, then open the report form for `reported`: in a new tab on the web, in the system browser on native. */
export async function reportUser(me: string | undefined, reported: string, openExternalUrl: OpenExternalUrl): Promise<void> {
  const ok = await showConfirmation({
    text: 'You will be redirected to a web form',
    subText: 'Fill out the form with as much detail as you can, including evidence of what happened.',
    image: reportImage,
    cancelLabel: 'Cancel',
    confirmLabel: 'Report'
  })
  if (!ok) return
  const url = siteUrl(`/report/players?player_address=${encodeURIComponent(me ?? '')}&reported_address=${encodeURIComponent(reported)}`)
  openExternal(url, openExternalUrl)
}
