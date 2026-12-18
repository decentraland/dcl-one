// A page for test/browser/purchaseDialog.browser.test.ts: the shop's purchase dialog in the web shell's dialog, laid out
// in a real browser, with the foundations' tokens the shell's document loads (the Sites root) and the HUD's.
import '@dcl/one-ui/foundations/colors/colors.css'
import '@dcl/one-ui/foundations/spacing/spacing.css'
import '@dcl/one-ui/foundations/layout/layout.css'
import type { ShopPurchaseStep } from '@dcl/one-ui/apps/shop/ui'
import { createShopOverlay } from '../../shell/shop/overlay'

document.documentElement.style.setProperty('--ui-scale', '1')
document.head.append(Object.assign(document.createElement('style'), { textContent: '*,*::before,*::after{animation:none!important;transition:none!important}' }))

const probe = window as unknown as {
  /** Buy Item with both payment options (under another name, where one is given). */
  showMethod: (name?: string) => void
  /** Any other step, in the same dialog. */
  showStep: (view: ShopPurchaseStep) => void
}

const ui = createShopOverlay(() => {})
const item = { name: "Santa's Hat", creator: 'Aurora', rarity: 'mythic', credits: 13, category: 'hat' }
probe.showMethod = (name) =>
  ui.show(
    { step: 'method', items: [{ ...item, name: name ?? item.name }], credits: { price: 13, balance: 82, pays: true }, mana: { price: 25n * 10n ** 18n, balance: 318n * 10n ** 18n, pays: true, rate: { wei: 192n * 10n ** 16n, exact: false } } },
    { onClose: () => {}, onPay: () => {} }
  )
probe.showStep = (view) => ui.show(view, { onClose: () => {} })
