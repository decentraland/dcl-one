import { BackpackModal } from '../backpack/BackpackModal'
import { MainMenuShell } from '../menu/MainMenuShell'
import type { ProfileState } from '../session/useEngineSession'

// Both the loading panel and the loaded Shop supply their own backdrop.
export function ShopShell({ profile, onNavigate, onClose, modal, children }: {
  profile: ProfileState
  onNavigate: (page: string) => void
  onClose: () => void
  modal?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  const p = profile.data
  return modal ? (
    <BackpackModal label="Shop" size="wide" onClose={onClose}>
      {children}
    </BackpackModal>
  ) : (
    <MainMenuShell
      active="shop"
      profileName={p?.name}
      profilePicture={p?.picture}
      profileAddress={p?.address}
      profileClaimed={p?.hasClaimedName}
      onNavigate={onNavigate}
      onClose={onClose}
      transparentBody
    >
      {children}
    </MainMenuShell>
  )
}
