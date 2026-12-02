// The purchase dialog over the app, in the shell's dialog (../dialogOverlay): ShopPurchaseDialog, with the buyer's
// confirmation taken there, where the wallet is, not in the app. Escape cancels unless the purchase is processing.

import emotesIcon from '@hud/assets/backpack/icon-emotes.webp'
import { CategoryIcon } from '@hud/features/backpack/categoryIcons'
import { ShopModal, ShopModalHeader, ShopPurchaseDialog, type ShopPurchaseItem, type ShopPurchaseStep } from '@dcl/one-ui/apps/shop/ui'
import { createShellDialogHost, ShellDialog } from '../dialogOverlay'
import type { ShellPurchaseItem, ShellPurchaseView, ShellShopUi } from './purchase'
import { ArmedButton } from '@hud/design'
import { explorerTxUrl } from '@ui/shop/checkout/chain/config'
import { CHAIN } from '@shop/model/chain'
import { NAME_PRICE_WEI } from '@shop/names/name'
import { formatMana, type ManaWei } from '@shop/model/money'
import { Button, MaskIcon } from '@dcl/one-ui'

function withIcon(item: ShellPurchaseItem): ShopPurchaseItem {
  const { category, ...rest } = item
  const categoryIcon = category === 'emote' ? <MaskIcon src={emotesIcon} size={16} /> : category ? <CategoryIcon category={category} size={16} /> : undefined
  return { ...rest, categoryIcon }
}

function toStep(view: Exclude<ShellPurchaseView, { step: 'nameMana' | 'nameApproved' | 'nameExit' }>): ShopPurchaseStep {
  return 'items' in view ? ({ ...view, items: view.items.map(withIcon) } as ShopPurchaseStep) : view
}

/** The dialog's host, mounted once in the shell page; `restoreFocus` gives the focus back to the app. */
export function createShopOverlay(restoreFocus: () => void): ShellShopUi {
  const host = createShellDialogHost(restoreFocus)
  return {
    show(view, handlers, how) {
      const endCheckout = handlers.onEndCheckout && <ArmedButton variant="secondary" size="dialog" onClick={handlers.onEndCheckout}>End checkout</ArmedButton>
      const allowanceNotice = endCheckout && <p>If you end this checkout, your MANA approval may remain active.</p>
      host.show(
        (quiet) => (
          <ShellDialog step={view.step} view={view} quiet={quiet} onEscape={view.step === 'processing' ? undefined : handlers.onClose}>
            {view.step === 'nameExit' ? (
              <ShopModal label="End this checkout?" actions={<>
                <Button appearance="hud" variant="secondary" size="dialog" onClick={handlers.onClose}>Close</Button>
                <ArmedButton size="dialog" onClick={handlers.onEndCheckout}>End this checkout</ArmedButton>
              </>}>
                <ShopModalHeader><h2>End checkout for {view.name}.dcl.eth?</h2></ShopModalHeader>
                <p>{view.message}</p>
                {view.hash && <a href={explorerTxUrl(CHAIN.ETHEREUM, view.hash) ?? undefined} target="_blank" rel="noopener noreferrer">View transaction on Etherscan</a>}
                <p>If your wallet still shows the request for {view.buyer} on Ethereum Mainnet, reject it there.</p>
                <p>{view.stage === 'approve' ? 'A later approval can set your controller allowance to 100 MANA and cost ETH gas.'
                  : 'A later registration can still charge 100 MANA plus ETH gas. A failed registration can also cost gas.'}</p>
                <p>This NAME stays on hold. Each additional checkout can incur its own charges and fees.</p>
              </ShopModal>
            ) : view.step === 'nameApproved' ? (
              <ShopModal label="MANA approval confirmed" actions={<>
                <Button appearance="hud" variant="secondary" size="dialog" onClick={handlers.onClose}>Close</Button>
                {endCheckout}
                {handlers.onSwitchNetwork && <Button appearance="hud" size="dialog" onClick={handlers.onSwitchNetwork}>Switch to Ethereum Mainnet</Button>}
              </>}>
                <ShopModalHeader><h2>MANA approval confirmed</h2></ShopModalHeader>
                <p>{view.message ?? `${handlers.onSwitchNetwork ? 'Switch to Ethereum Mainnet to continue registering' : 'Registration is currently unavailable for'} ${view.name}.dcl.eth.`}</p>
                {allowanceNotice}
              </ShopModal>
            ) : view.step === 'nameMana' ? (
              <ShopModal label={view.result ? 'NAME registered' : 'Register NAME'} actions={<>
                <Button appearance="hud" variant="secondary" size="dialog" onClick={handlers.onClose}>{view.result ? 'Done' : endCheckout ? 'Close' : 'Cancel'}</Button>
                {endCheckout}
                {!view.result && <ArmedButton size="dialog" disabled={view.balance == null || view.balance < NAME_PRICE_WEI} onClick={handlers.onConfirm}>Register with Ethereum MANA</ArmedButton>}
              </>}>
                <ShopModalHeader><h2>{view.result ? 'You registered' : 'Register'} {view.name}.dcl.eth</h2></ShopModalHeader>
                {view.result ? <>{view.balance != null && <p>Ethereum MANA balance: {formatMana(view.balance as ManaWei)}</p>}<a href={explorerTxUrl(CHAIN.ETHEREUM, view.hash) ?? undefined} target="_blank" rel="noopener noreferrer">Registration transaction</a></> : <>
                  <p>Register to {view.buyer} for 100 MANA on Ethereum Mainnet. You pay network fees in ETH.</p>
                  <p>Your Ethereum MANA balance is {formatMana(view.balance as ManaWei)}. Your wallet may ask you to approve 100 MANA before registration.</p>
                  {allowanceNotice}
                  {view.balance < NAME_PRICE_WEI && <p>You need 100 MANA on Ethereum to register this NAME.</p>}
                </>}
              </ShopModal>
            ) : view.step === 'pending' && 'nameTransaction' in view ? (
              <ShopModal label="Pending Ethereum transaction" actions={<>
                <Button appearance="hud" variant="secondary" size="dialog" onClick={handlers.onClose}>Close</Button>
                <Button appearance="hud" size="dialog" onClick={handlers.onCheckAgain}>Check again</Button>
                {handlers.onEndCheckout && <Button appearance="hud" variant="secondary" size="dialog" onClick={handlers.onEndCheckout}>End this checkout</Button>}
              </>}>
                <ShopModalHeader><h2>{view.message}</h2></ShopModalHeader>
                <p>{view.nameTransaction.name}.dcl.eth · {view.nameTransaction.step === 'approve' ? 'MANA approval' : 'Registration'} on Ethereum Mainnet for {view.nameTransaction.buyer}</p>
                {view.nameTransaction.hash && <a href={explorerTxUrl(CHAIN.ETHEREUM, view.nameTransaction.hash) ?? undefined} target="_blank" rel="noopener noreferrer">
                  {view.nameTransaction.step === 'approve' ? 'Approval' : 'Registration'} transaction on Etherscan
                </a>}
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
