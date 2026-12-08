
export type BackpackTab = 'wearables' | 'emotes'

let opener: ((tab: BackpackTab) => void) | null = null

export function setBackpackOpener(fn: ((tab: BackpackTab) => void) | null): void {
  opener = fn
}

export function openBackpack(tab: BackpackTab): void {
  opener?.(tab)
}
