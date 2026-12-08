import { BodyShape, PreviewEmote } from '@dcl/schemas'
import { createStore } from '@/data/lib/creators/store'
import {
  getRandomBaseWearables,
  getRandomBodyShape,
  getRandomColors,
  toBaseWearableUrns,
  type AvatarAttributes,
  type AvatarColors,
  type BaseWearable,
  type BaseWearableCategory,
  type BaseWearableSelection
} from '@/data/lib/creators/avatar'
import { ItemType } from '@/data/lib/creators/items'

type Dressable = { id: string; type: ItemType; category?: string }

type DressedKind = { type: ItemType; category?: string }

type Dressing = Pick<AvatarPreviewState, 'dressedItemIds' | 'dressedKinds'>

export type AvatarPreviewState = AvatarColors & {
  bodyShape: BodyShape
  baseWearables: Record<BodyShape, BaseWearableSelection> | null
  dressedItemIds: string[]
  dressedKinds: Record<string, DressedKind>
  emote: PreviewEmote
  isPlaying: boolean
  showSceneBoundaries: boolean
  setBodyShape: (bodyShape: BodyShape) => void
  setColor: (slot: keyof AvatarColors, hex: string) => void
  setBaseWearable: (bodyShape: BodyShape, category: BaseWearableCategory, urn: string | null) => void
  seedBaseWearables: (catalog: BaseWearable[]) => void
  randomize: (catalog: BaseWearable[]) => void
  dress: (item: Dressable) => void
  undress: (itemId: string) => void
  toggleDressed: (item: Dressable) => void
  setDressed: (items: Dressable[]) => void
  clearDressed: () => void
  setEmote: (emote: PreviewEmote) => void
  endEmote: () => void
  setPlaying: (isPlaying: boolean) => void
  toggleSceneBoundaries: () => void
}

const initialColors = getRandomColors()

export const useAvatarPreview = createStore<AvatarPreviewState>((set, get) => ({
  bodyShape: getRandomBodyShape(),
  ...initialColors,
  baseWearables: null,
  dressedItemIds: [],
  dressedKinds: {},
  emote: PreviewEmote.IDLE,
  isPlaying: false,
  showSceneBoundaries: false,
  setBodyShape: bodyShape => set({ bodyShape }),
  setColor: (slot, hex) => set({ [slot]: hex }),
  setBaseWearable: (bodyShape, category, urn) =>
    set(state => {
      const current = state.baseWearables ?? emptySelections()
      return { baseWearables: { ...current, [bodyShape]: { ...current[bodyShape], [category]: urn } } }
    }),
  seedBaseWearables: catalog => {
    if (get().baseWearables) return
    set({
      baseWearables: {
        [BodyShape.MALE]: getRandomBaseWearables(catalog, BodyShape.MALE),
        [BodyShape.FEMALE]: getRandomBaseWearables(catalog, BodyShape.FEMALE)
      }
    })
  },
  randomize: catalog => {
    const bodyShape = getRandomBodyShape()
    set(state => ({
      bodyShape,
      ...getRandomColors(),
      baseWearables: {
        ...(state.baseWearables ?? emptySelections()),
        [bodyShape]: getRandomBaseWearables(catalog, bodyShape)
      }
    }))
  },
  dress: item => set(state => dressOne(state, item)),
  undress: itemId => set(state => undressOne(state, itemId)),
  toggleDressed: item =>
    set(state => (state.dressedItemIds.includes(item.id) ? undressOne(state, item.id) : dressOne(state, item))),
  setDressed: items => set(() => items.reduce(dressOne, EMPTY_DRESSING)),
  clearDressed: () => set(EMPTY_DRESSING),
  setEmote: emote => set({ emote }),
  endEmote: () => set({ emote: PreviewEmote.IDLE, isPlaying: false }),
  setPlaying: isPlaying => set({ isPlaying }),
  toggleSceneBoundaries: () => set(state => ({ showSceneBoundaries: !state.showSceneBoundaries }))
}))

const EMPTY_DRESSING: Dressing = { dressedItemIds: [], dressedKinds: {} }

function competes(kind: DressedKind | undefined, item: Dressable): boolean {
  if (!kind || kind.type !== item.type) return false
  if (item.type === ItemType.EMOTE) return true
  return item.category !== undefined && kind.category === item.category
}

function dressOne(state: Dressing, item: Dressable): Dressing {
  const ids = state.dressedItemIds.filter(id => id === item.id || !competes(state.dressedKinds[id], item))
  const kinds = { ...state.dressedKinds, [item.id]: { type: item.type, category: item.category } }
  return toDressing(ids.includes(item.id) ? ids : [...ids, item.id], kinds)
}

function undressOne(state: Dressing, itemId: string): Dressing {
  return toDressing(
    state.dressedItemIds.filter(id => id !== itemId),
    state.dressedKinds
  )
}

function toDressing(dressedItemIds: string[], kinds: Record<string, DressedKind>): Dressing {
  const dressedKinds: Record<string, DressedKind> = {}
  for (const id of dressedItemIds) if (kinds[id]) dressedKinds[id] = kinds[id]
  return { dressedItemIds, dressedKinds }
}

function emptySelections(): Record<BodyShape, BaseWearableSelection> {
  const empty: BaseWearableSelection = { hair: null, facial_hair: null, upper_body: null, lower_body: null }
  return { [BodyShape.MALE]: { ...empty }, [BodyShape.FEMALE]: { ...empty } }
}

export type AvatarSelection = Pick<AvatarPreviewState, 'bodyShape' | 'skin' | 'eyes' | 'hair' | 'baseWearables'>

export function selectAvatarAttributes(state: AvatarSelection): AvatarAttributes {
  return {
    bodyShape: state.bodyShape,
    skin: state.skin,
    eyes: state.eyes,
    hair: state.hair,
    baseWearableUrns: toBaseWearableUrns(state.baseWearables?.[state.bodyShape], state.bodyShape),
    hasOutfit: state.baseWearables !== null
  }
}
