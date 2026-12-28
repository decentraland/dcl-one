import type { AnchorHTMLAttributes } from 'react'

type PromptedLink = { href: string } & Pick<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'target' | 'rel' | 'draggable' | 'onClick' | 'onAuxClick' | 'onContextMenu' | 'onDragStart'
>

/** The props of an anchor to `url` that opens only through `onOpen`, which asks the player first. Every browser way
 *  to open it (click, middle-click, context menu, drag) is taken over. The explicit target keeps the embed link
 *  guard of a framed page without an `open` handler (/play/app.html) from taking the click before `onOpen`. */
export function promptedLink(url: string, onOpen: (url: string) => void): PromptedLink {
  return {
    href: url,
    target: '_blank',
    rel: 'noreferrer noopener',
    draggable: false,
    onClick: (e) => {
      e.preventDefault()
      onOpen(url)
    },
    onAuxClick: (e) => {
      e.preventDefault()
      if (e.button === 1) onOpen(url)
    },
    onContextMenu: (e) => e.preventDefault(),
    onDragStart: (e) => e.preventDefault()
  }
}
