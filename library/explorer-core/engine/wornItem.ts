/** Whether a worn urn is this item: the item's own urn, or one of its tokens' (`<item>:<token>`).
 *  Case is ignored: a profile can spell an item otherwise than the catalog does (`espadrilles`,
 *  `Espadrilles`), and content pointers are lower case anyway. */
export function isWornItem(worn: string, item: string): boolean {
  const w = worn.toLowerCase()
  const i = item.toLowerCase()
  return w === i || w.startsWith(`${i}:`)
}
