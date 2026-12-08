// from: shop@94584a5c:app/src/lib/suggestionNavigation.ts
import type { ShopSearchRow } from "@dcl/one-ui"

export const NO_ACTIVE_ROW = -1

export const SUGGESTIONS_LISTBOX_ID = "search-suggestions"

export function nextActiveIndex(current: number, count: number, key: string): number | null {
  if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return null
  if (count <= 0) return NO_ACTIVE_ROW
  switch (key) {
    case "ArrowDown":
      return current < 0 || current >= count - 1 ? 0 : current + 1
    case "ArrowUp":
      return current <= 0 ? count - 1 : current - 1
    case "Home":
      return 0
    default:
      return count - 1
  }
}

export type SearchKey = {
  key: string
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
}

export type SearchKeyState = { open: boolean; activeIndex: number; count: number }

export type SearchKeyAction =
  { type: "move"; index: number } | { type: "activate" } | { type: "submit" } | { type: "close" } | { type: "clear" }

export function searchKeyAction(key: SearchKey, state: SearchKeyState): SearchKeyAction | null {
  if (key.isComposing || key.key === "Process") return null
  if (key.altKey || key.ctrlKey || key.metaKey) return null
  if (key.key === "Escape") return state.open ? { type: "close" } : { type: "clear" }
  if (key.shiftKey) return null
  if (key.key === "Enter") return state.open && state.activeIndex >= 0 ? { type: "activate" } : { type: "submit" }
  if (!state.open) return null
  if ((key.key === "Home" || key.key === "End") && state.activeIndex < 0) return null
  const index = nextActiveIndex(state.activeIndex, state.count, key.key)
  return index === null ? null : { type: "move", index }
}

export function suggestionRowId(kind: ShopSearchRow["kind"], key: string): string {
  const hex = Array.from(new TextEncoder().encode(key), b => b.toString(16).padStart(2, "0")).join("")
  return `search-row-${kind}-${hex}`
}
