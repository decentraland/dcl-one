// The purchase dialog over the app, in the shell's dialog (../dialogOverlay): ShopPurchaseDialog, with the buyer's
// confirmation taken there, where the wallet is, not in the app. Escape cancels unless the purchase is processing.

import emotesIcon from '@hud/assets/backpack/icon-emotes.webp'
import { CategoryIcon } from '@hud/features/backpack/categoryIcons'
import { ShopModal, ShopModalHeader, ShopPurchaseDialog, type ShopPurchaseItem, type ShopPurchaseStep } from '@dcl/one-ui/apps/shop/ui'
import { createShellDialogHost, ShellDialog } from '../dialogOverlay'
import type { ShellPurchaseItem, ShellPurchaseView, ShellShopUi } from './purchase'
import { ArmedButton } from '@hud/design'
import { NAME_PRICE_WEI } from '@shop/names/name'
import { formatMana, type ManaWei } from '@shop/model/money'
import { Button, MaskIcon } from '@dcl/one-ui'

function withIcon(item: ShellPurchaseItem): ShopPurchaseItem {
  const { category, ...rest } = item
  const categoryIcon = category === 'emote' ? <MaskIcon src={emotesIcon} size={16} /> : category ? <CategoryIcon category={category} size={16} /> : undefined
  return { ...rest, categoryIcon }
}

function toStep(view: Exclude<ShellPurchaseView, { step: 'nameMana' | 'nameApproved' }>): ShopPurchaseStep {
  return 'items' in view ? ({ ...view, items: view.items.map(withIcon) } as ShopPurchaseStep) : view
}

/** The dialog's host, mounted once in the shell page; `restoreFocus` gives the focus back to the app. */
export function createShopOverlay(restoreFocus: () => void): ShellShopUi {
  const host = createShellDialogHost(restoreFocus)
  return {
    show(view, handlers, how) {
      host.show(
        (quiet) => (
          <ShellDialog step={view.step} view={view} quiet={quiet} onEscape={view.step === 'processing' ? undefined : handlers.onClose}>
            {view.step === 'nameApproved' ? (
              <ShopModal label="MANA approval confirmed" actions={<>
                <Button appearance="hud" variant="secondary" size="dialog" onClick={handlers.onClose}>Close</Button>
                <ArmedButton size="dialog" onClick={handlers.onConfirm}>End checkout</ArmedButton>
              </>}>
                <ShopModalHeader><h2>MANA approval confirmed</h2></ShopModalHeader>
                <p>Registration of {view.name}.dcl.eth is unavailable. You can end this checkout. Your MANA approval may remain active.</p>
              </ShopModal>
            ) : view.step === 'nameMana' ? (
              <ShopModal label={view.result ? 'NAME registered' : 'Register NAME'} actions={<>
                <Button appearance="hud" variant="secondary" size="dialog" onClick={handlers.onClose}>{view.result ? 'Done' : 'Cancel'}</Button>
                {!view.result && <ArmedButton size="dialog" disabled={view.balance == null || view.balance < NAME_PRICE_WEI} onClick={handlers.onConfirm}>Register with Ethereum MANA</ArmedButton>}
              </>}>
                <ShopModalHeader><h2>{view.result ? 'You registered' : 'Register'} {view.name}.dcl.eth</h2></ShopModalHeader>
                {view.result ? <>{view.balance != null && <p>Ethereum MANA balance: {formatMana(view.balance as ManaWei)}</p>}<a href={`https://etherscan.io/tx/${view.hash}`} target="_blank" rel="noopener noreferrer">Registration transaction</a></> : <>
                  <p>Register to {view.buyer} for 100 MANA on Ethereum Mainnet. You pay network fees in ETH.</p>
                  <p>Your Ethereum MANA balance is {formatMana(view.balance as ManaWei)}. Your wallet may ask you to approve 100 MANA before registration.</p>
                  {view.balance < NAME_PRICE_WEI && <p>You need 100 MANA on Ethereum to register this NAME.</p>}
                </>}
              </ShopModal>
            ) : <ShopPurchaseDialog view={toStep(view)} {...handlers} />}
          </ShellDialog>
        ),
        how
      )
    },
    hide: () => host.hide()
  }
}
