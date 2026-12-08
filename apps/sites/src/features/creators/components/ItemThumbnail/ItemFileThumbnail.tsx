import type { ComponentProps } from 'react'
import type { Item } from '@/data/lib/creators/items'
import { useItemFileSrc } from '../../hooks/useItemFileSrc'
import { ItemThumbnail } from './ItemThumbnail'

type StoredFile = {
  item: Pick<Item, 'isPublished'>
  hash?: string | null
}

export function ItemFileThumbnail({ item, hash, ...props }: StoredFile & Omit<ComponentProps<typeof ItemThumbnail>, 'src'>) {
  return <ItemThumbnail {...props} src={useItemFileSrc(item, hash)} />
}

export function ItemFileImage({ item, hash, className }: StoredFile & { className?: string }) {
  const src = useItemFileSrc(item, hash)
  return src ? <img className={className} src={src} alt="" /> : null
}
