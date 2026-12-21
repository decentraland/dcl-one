// The self-preview session: launch lists of items the Backpack shows in place of the owned
// catalogue, in a session that saves nothing.
//   from: SystemApi.getSelfPreview (the launch options, checked by the engine at launch)
//   to:   the page, as `selfPreview`; ./wearables and ./emotes read the URN lists
import { BevyApi } from '../bevy-api'
import type { Ctx } from '../bridge'
import type { SelfPreviewOptions } from '@explorer-core/engine/generated'

const NONE: SelfPreviewOptions = { active: false, builderCollections: [], wearables: null, emotes: null, skipped: [] }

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

/** The wearable URNs the grid lists instead of the owned catalogue, or null outside that mode.
 *  Rejects when the engine cannot answer now. */
export async function previewWearableUrns(): Promise<string[] | null> {
  return (await selfPreview()).wearables
}

/** The emote URNs the grid lists beside the base emotes, or null outside that mode. Rejects when
 *  the engine cannot answer now. */
export async function previewEmoteUrns(): Promise<string[] | null> {
  return (await selfPreview()).emotes
}

export function registerSelfPreview(ctx: Ctx): void {
  const send = async (): Promise<void> => {
    // an unanswered read rejects, so the page is told its request failed and can ask again
    const { active } = await selfPreview()
    ctx.send({ kind: 'selfPreview', active, failures: [] })
  }
  ctx.on('hello', send)
  ctx.on('getSelfPreview', send)
}
