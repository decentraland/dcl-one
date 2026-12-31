// The names of the shell's message as an operation moves on and of the protocol's version, apart from the protocol's
// code (shopProtocol, which reads the whole message with the Shop's own rules): a page that only listens for what was
// bought, as the HUD's Backpack does, loads none of that code.

export const SHOP_PROTOCOL = 1

/** The message the shell posts as an operation moves on. */
export const SHOP_EVENT = 'bevy-shell:shop'

/**
 * What a succeeded item operation shows of a line it bought (its `shown`), from the catalogue row the shell sold it from,
 * for a page that draws the item before the server lists it (the HUD's Backpack). For display only: it proves nothing.
 */
export interface ShopShownItem {
  /** The line's, lowercase. */
  contract: string
  itemId: string
  /** The item's urn, with no token id. */
  urn: string
  name: string
  /** `emote`, or the wearable's body part. */
  category: string
  rarity: string
  smart?: true
}
