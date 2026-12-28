// Generic server-side-paginated owned-items catalog (backpack grid). One `catalogQuery` handler
// dispatches by `catalog` kind to a per-type page fetcher and emits a uniform `catalogPage`.
//   wearables → wearables.ts fetchWearablesPage (catalyst /explorer/:address/wearables, paged)
//   emotes    → TODO: reuse the same pattern (currently served by the getEmotes domain, uncapped).
import { getPlayer } from '@dcl/sdk/players'
import { fetchWearablesPage } from './wearables'
import { onDraftsChanged } from './builderPreview'
import type { Ctx } from '../bridge'
import type { CatalogQueryRequest, Wearable } from '@explorer-core/engine/protocol'

export function registerCatalog(ctx: Ctx): void {
  let lastWearables: CatalogQueryRequest | null = null
  // a resend shares its query's requestId, so an older answer that ends later is dropped here
  let answers = 0
  const answer = async (msg: CatalogQueryRequest, replay = false): Promise<void> => {
    if (msg.catalog === 'wearables') lastWearables = msg
    const run = ++answers
    const me = getPlayer()
    // A page that could not be read says so: an empty one would read as an empty category.
    const unread: { items: Wearable[]; total: number; failed: boolean } = { items: [], total: 0, failed: true }
    let page = unread
    if (me != null) {
      if (msg.catalog === 'wearables') {
        page = await fetchWearablesPage(me.userId, {
          page: msg.page,
          pageSize: msg.pageSize,
          category: msg.category,
          search: msg.search,
          orderBy: msg.orderBy,
          direction: msg.direction,
          collectiblesOnly: msg.collectiblesOnly,
          smartOnly: msg.smartOnly,
          replay
        }).catch(() => unread)
      } else {
        // TODO(emotes): route emotes through the same paged fetcher.
        console.log('[catalog] emotes pagination not implemented yet')
        page = { ...unread, failed: false }
      }
    }
    if (run !== answers) return
    ctx.send({ kind: 'catalogPage', catalog: msg.catalog, items: page.items, total: page.total, failed: page.failed, requestId: msg.requestId })
  }
  ctx.on('catalogQuery', answer)
  // the page keeps the newest request's answer, so the last query answered again replaces its items
  onDraftsChanged(() => {
    if (lastWearables != null) answer(lastWearables, true).catch((err: unknown) => console.error('[catalog] resend after the drafts changed failed', err))
  })
}
