// /create's note that a previewed builder collection changed: its tab posts the collection id here
// after a save, and the shell, a top-level page of the same origin, passes it to the app. The /play
// tab is opened with noopener, so the note can't use the opener; the bridge scene can't listen
// itself, since its channel names carry the app's boot id.

export const BUILDER_PREVIEW_CHANNEL = 'dcl-builder-preview'

export type BuilderPreviewNote = { v: 1; collectionId: string }

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The collection id of a well-formed note, else null. */
export function noteCollection(data: unknown): string | null {
  const note = data as Partial<BuilderPreviewNote> | null
  if (note?.v !== 1 || typeof note.collectionId !== 'string' || !LOWERCASE_UUID.test(note.collectionId)) return null
  return note.collectionId
}

/** Passes each well-formed note to `post` as `bevy-shell:builder-preview`; returns the unsubscribe. */
export function relayBuilderPreview(post: (message: { type: 'bevy-shell:builder-preview'; collectionId: string }) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {}
  const channel = new BroadcastChannel(BUILDER_PREVIEW_CHANNEL)
  channel.onmessage = (e: MessageEvent) => {
    const collectionId = noteCollection(e.data)
    if (collectionId != null) post({ type: 'bevy-shell:builder-preview', collectionId })
  }
  return () => channel.close()
}
