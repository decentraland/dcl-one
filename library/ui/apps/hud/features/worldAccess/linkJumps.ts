// Where a link's world sends the player when it asks for a password or refuses them: a link has
// nowhere to go back to, so its dialogs offer these instead of Cancel.

export type LinkJump = 'lobby' | 'genesis'

/** The order the jumps are offered in: the first is the password prompt's second action and the
 *  refusal's only one, the next the password prompt's third. Pending Design's confirmation. */
export const LINK_JUMP_ORDER: readonly LinkJump[] = ['lobby', 'genesis']

export const LINK_JUMP_LABEL: Record<LinkJump, string> = {
  lobby: 'Jump to Lobby',
  genesis: 'Jump to Genesis Plaza'
}

/** The jumps this host can make, in order: the desktop engine cannot return to the lobby. */
export function linkJumps(native: boolean): LinkJump[] {
  return LINK_JUMP_ORDER.filter((jump) => jump !== 'lobby' || !native)
}
