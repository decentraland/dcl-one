import { useCallback, useMemo, useReducer, useRef, useState } from 'react'
import { useSpringBones } from '../../hooks/useSpringBones'
import { createItemDraft, isItemDraftDirty, itemDraftReducer, type ItemDraft } from '@/data/lib/creators/itemDraft'
import type { Item } from '@/data/lib/creators/items'
import {
  rebaseSpringBoneParams,
  sameSpringBoneParams,
  type SpringBoneParamsByHash
} from '@/data/lib/creators/springBones'

const EMPTY_DRAFT: ItemDraft = {
  name: '',
  description: '',
  utility: '',
  category: null,
  rarity: null,
  hides: [],
  tags: [],
  loop: false,
  blockVrmExport: false,
  outlineCompatible: true,
  useVertexColor: false,
  thumbnail: null,
  video: null,
  mappings: null
}

/**
 * The properties form state for the selected item: field draft plus spring bone params. Another item resets it; a new
 * read of the same item changes only what the creator did not edit.
 */
export function useItemForm(item: Item | null) {
  const [draft, dispatch] = useReducer(itemDraftReducer, item, initial =>
    initial ? createItemDraft(initial) : EMPTY_DRAFT
  )
  const springBones = useSpringBones(item)
  const { initialParams } = springBones
  // A save calls the `reset` of the render it started in: the item may have been read again since.
  const initialParamsRef = useRef(initialParams)
  initialParamsRef.current = initialParams
  const [springBoneParams, setSpringBoneParams] = useState<SpringBoneParamsByHash>(initialParams)
  const [base, setBase] = useState({ item, initialParams })

  if (item !== base.item || initialParams !== base.initialParams) {
    const previous = base.item?.id === item?.id ? base.item : null
    setBase({ item, initialParams })
    if (item) dispatch(previous ? { type: 'rebase', from: previous, to: item } : { type: 'reset', item })
    setSpringBoneParams(
      previous ? rebaseSpringBoneParams(springBoneParams, base.initialParams, initialParams) : initialParams
    )
  }

  const isDraftDirty = useMemo(() => (item ? isItemDraftDirty(draft, item) : false), [draft, item])
  const isSpringBonesDirty = useMemo(
    () => !sameSpringBoneParams(springBoneParams, initialParams),
    [springBoneParams, initialParams]
  )

  const reset = useCallback((from: Item) => {
    dispatch({ type: 'reset', item: from })
    setSpringBoneParams(initialParamsRef.current)
  }, [])

  return {
    draft,
    springBones,
    dispatch,
    springBoneParams,
    setSpringBoneParams,
    isDraftDirty,
    isSpringBonesDirty,
    isDirty: isDraftDirty || isSpringBonesDirty,
    reset
  }
}
