// The self-preview session: launch lists of items the Backpack shows in place of the owned
// catalogue, in a session that saves nothing.
//   from: SystemApi.getSelfPreview (the launch options, checked by the engine at launch)
//   to:   the page, as `selfPreview`; ./wearables and ./emotes read the URN lists and the builder
//         collections (./builderPreview)
import { BevyApi } from '../bevy-api'
import { builderFailures, loadBuilderCollections, registerBuilderPreview } from './builderPreview'
import type { Ctx } from '../bridge'
import type { SelfPreviewOptions } from '@explorer-core/engine/generated'

const NONE: SelfPreviewOptions = { active: false, builderCollections: [], wearables: [], emotes: [], skipped: [] }

let session: Promise<SelfPreviewOptions> | null = null

/** The session's launch lists, read once; empty when the engine lacks the call. A failed read is
 *  logged and not kept, so the next caller asks again rather than taking a saving-off session for a
 *  normal one. */
export async function selfPreview(): Promise<SelfPreviewOptions> {
  const read = BevyApi.getSelfPreview
  if (read == null) return NONE
  session ??= read().catch((e: unknown) => {
    session = null
    console.error('[selfPreview] read failed', e)
    throw e
  })
  return await session
}

// A value left out as invalid may have named an item of either list, so an empty list then shows
// nothing rather than the owned items under a preview notice.
function listed(urns: string[], { active, skipped }: SelfPreviewOptions): string[] | null {
  return urns.length > 0 || (active && skipped.length > 0) ? urns : null
}

/** The wearable URNs the grid lists instead of the owned catalogue, or null outside that mode.
 *  Rejects when the engine cannot answer now. */
export async function previewWearableUrns(): Promise<string[] | null> {
  const options = await selfPreview()
  return listed(options.wearables, options)
}

/** The emote URNs the grid lists beside the base emotes, or null outside that mode. Rejects when
 *  the engine cannot answer now. */
export async function previewEmoteUrns(): Promise<string[] | null> {
  const options = await selfPreview()
  return listed(options.emotes, options)
}

/** The builder collection ids the grids list, or null outside that mode. Rejects when the engine
 *  cannot answer now. */
export async function previewBuilderCollections(): Promise<string[] | null> {
  const { builderCollections } = await selfPreview()
  return builderCollections.length > 0 ? builderCollections : null
}

export function registerSelfPreview(ctx: Ctx): void {
  const send = async (): Promise<void> => {
    // an unanswered read sends nothing: the page asks again when the Backpack first opens
    const options = await selfPreview().catch(() => null)
    if (options == null) return
    // the notice shows at once; the builder's answers can take a while
    ctx.send({ kind: 'selfPreview', active: options.active, failures: builderFailures() })
    if (options.builderCollections.length === 0) return
    await loadBuilderCollections(options.builderCollections)
    ctx.send({ kind: 'selfPreview', active: options.active, failures: builderFailures() })
  }
  registerBuilderPreview(() => {
    send().catch((e: unknown) => console.error('[selfPreview] send failed', e))
  })
  ctx.on('hello', send)
  ctx.on('getSelfPreview', send)
}
