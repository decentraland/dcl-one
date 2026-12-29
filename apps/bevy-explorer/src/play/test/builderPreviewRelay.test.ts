// The web shell's relay of /create's note that a previewed builder collection changed
// (shell/builderPreview): a well-formed note reaches the app, anything else is dropped.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUILDER_PREVIEW_CHANNEL, noteCollection, relayBuilderPreview } from '../shell/builderPreview'

const ID = '0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6'
let stop: () => void = () => {}
afterEach(() => stop())

describe('the builder preview relay', () => {
  it('passes the id of a well-formed note only', () => {
    expect(noteCollection({ v: 1, collectionId: ID })).toBe(ID)
    for (const bad of [null, 'x', { v: 2, collectionId: ID }, { v: 1, collectionId: ID.toUpperCase() }, { v: 1, collectionId: 'test' }, { v: 1 }]) {
      expect(noteCollection(bad)).toBeNull()
    }
  })

  it('relays a note posted on the channel to the app and nothing else', async () => {
    const post = vi.fn()
    stop = relayBuilderPreview(post)
    const sender = new BroadcastChannel(BUILDER_PREVIEW_CHANNEL)
    sender.postMessage({ v: 1, collectionId: 'not-a-uuid' })
    sender.postMessage({ v: 1, collectionId: ID, extra: 'dropped' })
    await vi.waitFor(() => expect(post).toHaveBeenCalled())
    sender.close()
    expect(post.mock.calls).toEqual([[{ type: 'bevy-shell:builder-preview', collectionId: ID }]])
  })

  it('keeps the channel name /create posts on', () => {
    expect(BUILDER_PREVIEW_CHANNEL).toBe('dcl-builder-preview')
  })
})
