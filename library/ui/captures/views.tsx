// The screens captures/capture.ts photographs: each one the real components, drawn from fixed data, so what they show
// depends on the code alone. Add a view where a screen or a state is built, beside the flow it belongs to.
import type { ReactNode } from 'react'
import {
  Button,
  Modal,
  ShopAuthorizeSteps,
  ShopBuyManaDialog,
  ShopApproveOffers,
  ShopOffersUnauthorized,
  ShopCancelOffer,
  ShopOfferCancelled,
  ShopEthereumChecks,
  ShopEthereumNotice,
  ShopEthereumReview,
  ShopEthereumSend,
  ShopManaAmount,
  ShopSendOffer,
  type ShopEthereumFunds,
  type ShopAuthorizeStepsProps,
  type ShopEthereumItem,
  type ShopSendOfferStep
} from '@dcl/one-ui'
import type { ManaWei } from '../../shop/model/money'

export type CaptureView = {
  /** `<area>/<flow>/<state>`, in lowercase words joined by hyphens: the file's name and what `--views` matches. */
  id: string
  /** What a reader sees, in a sentence. */
  title: string
  /**
   * Texts the drawn view must show, which tell its state from the flow's others: a capture without them is not of
   * this state. Matched case-insensitively against the page's rendered text, whitespace collapsed.
   */
  shows: readonly string[]
  render(): ReactNode
}

const noop = () => undefined
const MANA = 10n ** 18n
const micro = (n: number) => BigInt(n) * 10n ** 12n
const PRICE = 13_500n * MANA
// Cards load only https or root-relative images: the capture page serves the gallery's pictures
// (gallery/src/examples/assets) at /assets/.
const ACCOUNT = '0x1234567890abcdef1234567890abcdef12345678'
const ITEM: ShopEthereumItem = {
  name: 'Sunset Estate',
  kind: 'Estate',
  image: '/assets/place-thumbnail.webp'
}
const SUBJECT = 'This Estate'
const TX = 'https://etherscan.io/tx/0x1'
// $0.04975555 a MANA and $3,400.12345678 an ETH, at a price feed's eight decimals.
const USD = {
  mana: { rate: 4_975_555n, decimals: 8 },
  eth: { rate: 340_012_345_678n, decimals: 8 }
}
const funds = (mana: bigint | null, eth: bigint | null): ShopEthereumFunds => ({
  mana: { needed: PRICE, balance: mana },
  eth: { likelyFee: micro(1200), maxFee: micro(3800), balance: eth }
})

/** Paying on Ethereum from an email account: the checks, the review, sending, and how it ends. */
const SHOP_ETHEREUM: CaptureView[] = [
  {
    id: 'shop/ethereum/checking',
    title: 'Checks: reading the balances',
    shows: ['MANA on Ethereum Checking…', 'ETH for the network fee Checking…'],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        funds="checking"
        onContinue={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/checks-short',
    title: 'Checks: enough MANA, not enough ETH for the fee',
    shows: ['13,500 needed · you have 15,000 Ready', 'you have 0.0005 Buy ETH'],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        funds={funds(15_000n * MANA, micro(500))}
        onContinue={noop}
        onBuyMana={noop}
        onBuyEth={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/checks-reported',
    title: 'Checks: the token was reported as stolen',
    shows: ['This item was reported as stolen', "It can't be bought, sold or rented here."],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        reported
        funds={funds(15_000n * MANA, micro(500))}
        onContinue={noop}
        onBuyMana={noop}
        onBuyEth={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/checks-ready',
    title: 'Checks: ready to continue',
    shows: ['you have 15,000 Ready', 'you have 0.021 Ready'],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        funds={funds(15_000n * MANA, micro(21_000))}
        onContinue={noop}
        onBuyMana={noop}
        onBuyEth={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/checks-unread',
    title: 'Checks: short on MANA, and the ETH balance could not be read',
    shows: ['you have 4,000 Buy MANA', "We couldn't check your ETH balance Try again"],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        funds={funds(4_000n * MANA, null)}
        onContinue={noop}
        onBuyMana={noop}
        onBuyEth={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/checks-no-eth',
    title: 'Checks: no ETH for the fee, and nothing here sells it: where to send some',
    shows: ['Add ETH to your account', 'Copy address', 'Check again'],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        funds={funds(15_000n * MANA, 0n)}
        address={ACCOUNT}
        onContinue={noop}
        onBuyMana={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/checks-buy-both',
    title: 'Checks: short of both, with a way to buy each and to send them',
    shows: ['Buy MANA', 'Buy ETH', 'Already have MANA and ETH?', 'Copy address'],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        funds={funds(4_000n * MANA, 0n)}
        address={ACCOUNT}
        onContinue={noop}
        onBuyMana={noop}
        onBuyEth={noop}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/checks-eth-on-its-way',
    title: 'Checks: the ETH was bought and is on its way',
    shows: ['13,500 needed · you have 15,000 Ready', 'View status'],
    render: () => (
      <ShopEthereumChecks
        subject={SUBJECT}
        funds={funds(15_000n * MANA, 0n)}
        address={ACCOUNT}
        onContinue={noop}
        onBuyMana={noop}
        onBuyEth={noop}
        onItsWay={{ eth: true }}
        onRetry={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/buy-eth-intro',
    title: 'Buy ETH: the introduction',
    shows: ['Buy ETH', 'ETH is added directly to your account', 'Continue to Transak'],
    render: () => (
      <ShopBuyManaDialog currency="ETH" step={{ kind: 'intro', onContinue: noop }} onClose={noop} />
    )
  },
  {
    id: 'shop/ethereum/buy-eth-processing',
    title: 'Buy ETH: on its way',
    shows: ['Your ETH is on its way!', '0.0123', 'Back to your purchase'],
    render: () => (
      <ShopBuyManaDialog
        currency="ETH"
        step={{ kind: 'status', outcome: 'pending', network: 'ethereum', amount: 0.0123 }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/buy-eth-done',
    title: 'Buy ETH: it arrived',
    shows: ["You're all set!", '+0.0123', 'Back to your purchase'],
    render: () => (
      <ShopBuyManaDialog
        currency="ETH"
        step={{ kind: 'status', outcome: 'completed', network: 'ethereum', amount: 0.0123 }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/buy-eth-failed',
    title: 'Buy ETH: the payment failed',
    shows: ["The payment didn't go through", 'No ETH was sent.', 'Try again'],
    render: () => (
      <ShopBuyManaDialog
        currency="ETH"
        step={{ kind: 'status', outcome: 'failed', network: 'ethereum', onRetry: noop }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/buy-eth-unconfirmed',
    title: "Buy ETH: complete, but what it bought isn't known",
    shows: ['This purchase is complete', "We couldn't confirm what it bought."],
    render: () => (
      <ShopBuyManaDialog
        currency="ETH"
        step={{ kind: 'status', outcome: 'unconfirmed', network: 'ethereum' }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/review',
    title: 'Review: authorize the MANA, then buy',
    shows: ['Authorize MANA: lets the Marketplace spend the 13,500 MANA.', 'Authorize and buy'],
    render: () => (
      <ShopEthereumReview
        item={ITEM}
        spender="the Marketplace"
        price={PRICE}
        fee={{ likely: micro(1200), max: micro(3800) }}
        steps={['approve', 'buy']}
        usd={USD}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/review-price-moved',
    title: 'Review: the price is not the one the page showed',
    shows: ['It was 13,500 MANA and it is now 14,000 MANA.', 'Buy at the new price'],
    render: () => (
      <ShopEthereumReview
        item={ITEM}
        spender="the Marketplace"
        price={14_000n * MANA}
        quoted={PRICE}
        fee={{ likely: micro(1200), max: micro(3800) }}
        steps={['approve', 'buy']}
        usd={USD}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/review-changed',
    title: 'Review: the listing changed while it was open',
    shows: ['This listing changed', 'Close this and review it again.'],
    render: () => (
      <ShopEthereumReview
        item={ITEM}
        spender="the Marketplace"
        price={PRICE}
        blocked="changed"
        fee={{ likely: micro(1200), max: micro(3800) }}
        steps={['approve', 'buy']}
        usd={USD}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/review-no-history',
    title: 'Review: the browser cannot keep what is sent',
    shows: ["This browser can't keep your purchases", 'Allow site data for this page'],
    render: () => (
      <ShopEthereumReview
        item={ITEM}
        spender="the Marketplace"
        price={PRICE}
        blocked="history"
        fee={{ likely: micro(1200), max: micro(3800) }}
        steps={['approve', 'buy']}
        usd={USD}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/review-one-step',
    title: 'Review: already authorized, one step',
    shows: ['up to 0.0019 Buy', 'sends it from your email account'],
    render: () => (
      <ShopEthereumReview
        item={ITEM}
        spender="the Marketplace"
        price={PRICE}
        fee={{ likely: micro(600), max: micro(1900) }}
        steps={['buy']}
        usd={USD}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/review-usd-cap',
    title: 'Review: a price set in USD, authorized up to its cap',
    shows: ['Authorize MANA: lets the Marketplace spend up to 14,000 MANA.'],
    render: () => (
      <ShopEthereumReview
        item={ITEM}
        spender="the Marketplace"
        price={PRICE}
        approve={14_000n * MANA}
        fee={{ likely: micro(1200), max: micro(3800) }}
        steps={['approve', 'buy']}
        usd={USD}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/sending-first',
    title: 'Sending: the authorization is on its way',
    shows: ['Authorizing MANA: waiting for the network', 'Buying: not sent yet'],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'sending',
          steps: [
            { step: 'approve', state: 'sent' },
            { step: 'buy', state: 'waiting' }
          ]
        }}
        txUrl={TX}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/sending-purchase',
    title: 'Sending: authorized, the purchase is on its way',
    shows: ['MANA authorized Buying: waiting for the network'],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'sending',
          steps: [
            { step: 'approve', state: 'confirmed' },
            { step: 'buy', state: 'sent' }
          ]
        }}
        txUrl={TX}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/fee-moved',
    title: 'The fee went up before sending: confirm the new one',
    // Before anything was sent: what tells it from the fee going up after the authorization.
    shows: [
      'Nothing was sent and nothing was charged.',
      'up to 0.0051 · you have 0.021 Confirm the new fee'
    ],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [
            { step: 'approve', state: 'waiting' },
            { step: 'buy', state: 'waiting' }
          ],
          confirmedMax: micro(3800),
          fee: { likely: micro(1600), max: micro(5100) },
          ethBalance: micro(21_000)
        }}
        usd={USD}
        onConfirmFee={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/fee-moved-short',
    title: 'The fee went up and the ETH no longer covers it: buy ETH',
    shows: ['You need more ETH for the new fee. Buy ETH'],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [
            { step: 'approve', state: 'waiting' },
            { step: 'buy', state: 'waiting' }
          ],
          confirmedMax: micro(3800),
          fee: { likely: micro(1600), max: micro(5100) },
          ethBalance: micro(4000)
        }}
        usd={USD}
        onConfirmFee={noop}
        onBuyEth={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/fee-moved-after-approval',
    title: 'The fee went up after the authorization was confirmed',
    shows: [
      'MANA authorized fee paid · 0.0008 ETH Buying: not sent yet',
      'If you cancel, the approval stays'
    ],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'fee-moved',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'waiting' }
          ],
          confirmedMax: micro(3000),
          fee: { likely: micro(1600), max: micro(5100) },
          ethBalance: micro(21_000)
        }}
        usd={USD}
        onConfirmFee={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/complete',
    title: 'Purchase complete',
    shows: ['Purchase complete!', 'Bought fee paid · 0.0011 ETH', 'My items', 'Continue shopping'],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'complete',
          item: ITEM,
          price: PRICE,
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'confirmed', fee: micro(1100) }
          ]
        }}
        txUrl={TX}
        onMyItems={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/notice-estate-changed',
    title: "Notice: the Estate doesn't hold the parcels the page shows",
    shows: [
      "This Estate's parcels changed, so it isn't the one this page shows.",
      'Nothing was sent.'
    ],
    render: () => <ShopEthereumNotice reason="estate-changed" onClose={noop} />
  },
  {
    id: 'shop/ethereum/notice-unread',
    title: 'The listing could not be read',
    shows: ["This listing couldn't be read", 'Try again'],
    render: () => <ShopEthereumNotice reason="listing-unread" onRetry={noop} onClose={noop} />
  },
  {
    id: 'shop/ethereum/failed',
    title: 'The purchase failed on the network',
    shows: ['Buy turned down fee spent · 0.0011 ETH'],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'failed',
          reason: 'reverted',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'failed', fee: micro(1100) }
          ]
        }}
        txUrl={TX}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/stopped-after-approval',
    title: 'Stopped after the authorization',
    shows: ['The rest of your purchase was stopped before it was sent.'],
    render: () => (
      <ShopEthereumSend
        state={{
          kind: 'failed',
          reason: 'rejected',
          steps: [
            { step: 'approve', state: 'confirmed', fee: micro(800) },
            { step: 'buy', state: 'waiting' }
          ]
        }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/stopped-sold',
    title: 'Stopped before sending: someone else bought it first',
    shows: ['Someone else bought it first, so nothing was sent. Nothing was charged.'],
    render: () => (
      <ShopEthereumSend
        state={{ kind: 'failed', reason: 'rejected', cause: 'sold', steps: [] }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/unconfirmed',
    title: 'Not confirmed yet: look for it again',
    shows: ['It can still go through', 'Check again'],
    render: () => (
      <ShopEthereumSend
        state={{ kind: 'unconfirmed' }}
        txUrl={TX}
        onCheckAgain={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/unconfirmed-lost',
    title: 'Ethereum no longer knows the purchase: try again in its place',
    shows: ["you can't be charged for both", 'Try again'],
    render: () => (
      <ShopEthereumSend
        state={{ kind: 'unconfirmed' }}
        txUrl={TX}
        onTryAgain={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/unconfirmed-lost-not-on-sale',
    title: 'Ethereum no longer knows the purchase and nothing is on sale: dismiss it',
    shows: ['nothing on sale here to try again with', 'Dismiss'],
    render: () => (
      <ShopEthereumSend
        state={{ kind: 'unconfirmed' }}
        txUrl={TX}
        onDismiss={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/notice-waits',
    title: 'Another purchase of the account is on its way',
    shows: ['Another purchase is on its way', 'Check again'],
    render: () => <ShopEthereumNotice reason="waits" txUrl={TX} onRetry={noop} onClose={noop} />
  }
]

const OFFERED = {
  name: 'Riverside Estate',
  kind: 'Estate',
  image: '/assets/place-thumbnail.webp'
} as const
const OFFERED_ESTATE = { ...OFFERED, detail: 'Estate · 3 parcels' } as const
const OFFER_NOTE =
  'Offers last 7 days unless you pick another date. Your MANA stays in your account until the seller accepts. Cancelling sooner costs a network fee.'
const APPROVAL = {
  contract: { name: 'DecentralandMarketplaceEthereum', href: TX },
  chain: 'Ethereum'
}
const FEE = { likelyFee: 1_200_000_000_000_000n, maxFee: 3_800_000_000_000_000n }
const offerForm = (
  over: Partial<Extract<ShopSendOfferStep, { kind: 'form' }>>
): ShopSendOfferStep => ({
  kind: 'form',
  network: 'ethereum',
  price: '12000',
  onPrice: noop,
  priceInUsd: '≈ $6,000.00',
  expiresAt: '2026-12-23',
  minExpiresAt: '2026-12-17',
  onExpiresAt: noop,
  expiryNote: OFFER_NOTE,
  amount: '12,000',
  canSend: true,
  onSend: noop,
  ...over
})
const held = (mana: bigint, eth: bigint) => ({
  kind: 'pays' as const,
  funds: { mana: { needed: 12_000n * 10n ** 18n, balance: mana }, eth: { ...FEE, balance: eth } },
  address: ACCOUNT,
  onRetry: noop
})

const COMPLETES = {
  kind: 'complete' as const,
  network: 'polygon' as const,
  settingsHref: '#settings',
  onNext: noop
}
const OFFERS_PERMISSION = {
  contract: { name: 'Decentraland Marketplace', href: TX },
  chain: 'Polygon',
  total: '180',
  parts: { offer: '120', others: '60' }
}

/** A wallet's offer in two steps, then an email account's on Ethereum, from its own address. */
const SHOP_OFFERS: readonly CaptureView[] = [
  {
    id: 'shop/offers/authorize',
    title: "A wallet's offer: authorizing its MANA, the first step",
    shows: ['Complete your offer', 'Authorize MANA', 'Only what your offers need'],
    render: () => (
      <ShopSendOffer
        item={OFFERED_ESTATE}
        balance="4,250"
        step={{ ...COMPLETES, at: 'authorize', approval: OFFERS_PERMISSION }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/authorizing',
    title: "A wallet's offer: its MANA being authorized",
    shows: ['Authorize 180 MANA in your wallet'],
    render: () => (
      <ShopSendOffer
        item={OFFERED_ESTATE}
        balance="4,250"
        step={{
          ...COMPLETES,
          at: 'authorize',
          approval: OFFERS_PERMISSION,
          busy: 'Authorize 180 MANA in your wallet, then wait for Polygon to confirm it.'
        }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/sign',
    title: "A wallet's offer: signing it, the second step",
    shows: ['Sign your offer', 'Sign to place your offer of 120 MANA'],
    render: () => (
      <ShopSendOffer
        item={OFFERED_ESTATE}
        balance="4,250"
        step={{ ...COMPLETES, at: 'sign', amount: '120' }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/sent',
    title: "A wallet's offer, sent",
    shows: ['Offer sent!', 'You can track your offer in My offers'],
    render: () => (
      <ShopSendOffer
        item={OFFERED_ESTATE}
        step={{ kind: 'sent', myOffers: { href: '#offers' }, onContinue: noop }}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/ethereum-pays',
    title: 'An offer on Ethereum: the MANA and the fee it needs',
    shows: ['Offers last 7 days', 'ETH for the network fee', 'take up to'],
    render: () => (
      <ShopSendOffer
        item={OFFERED_ESTATE}
        step={offerForm({
          ethereum: held(50_000n * 10n ** 18n, 20_000_000_000_000_000n),
          approval: { ...APPROVAL, total: '12,000' }
        })}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/ethereum-covered',
    title: 'An offer on Ethereum whose MANA is already authorized: no fee',
    shows: ['costs no network fee'],
    render: () => (
      <ShopSendOffer
        item={OFFERED_ESTATE}
        step={offerForm({ ethereum: { kind: 'covered' } })}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/ethereum-short',
    title: 'An offer on Ethereum without the MANA and the ETH it needs',
    shows: ['Add MANA and ETH to your account', 'Copy address'],
    render: () => (
      <ShopSendOffer
        item={OFFERED_ESTATE}
        step={offerForm({ ethereum: held(4_000n * 10n ** 18n, 0n), canSend: false })}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/ethereum-authorizing',
    title: 'An offer on Ethereum: its MANA being authorized',
    shows: ['Authorizing your MANA', 'waiting for the network'],
    render: () => (
      <ShopEthereumSend
        purpose="offer"
        state={{ kind: 'sending', steps: [{ step: 'approve', state: 'sent' }] }}
        txUrl={TX}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/ethereum-cancel',
    title: 'Cancelling an offer on Ethereum: its fee, and the free way out',
    shows: ['Cancel your offer', 'at no cost'],
    render: () => (
      <ShopCancelOffer
        item={OFFERED}
        offered={<ShopManaAmount wei={(12_000n * 10n ** 18n) as ManaWei} chainId={1} />}
        expires="December 23"
        funds={held(0n, 20_000_000_000_000_000n).funds}
        onRetry={noop}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/ethereum-half-authorized',
    title: 'An offer on Ethereum: the fee moved with the old authorization already cleared',
    shows: ['Nothing else was sent', "sellers can't accept the offers you have open"],
    render: () => (
      <ShopEthereumSend
        purpose="offer"
        state={{
          kind: 'fee-moved',
          steps: [{ step: 'approve', state: 'waiting', cleared: true, fee: 400_000_000_000_000n }],
          confirmedMax: 2_000_000_000_000_000n,
          fee: { likely: 2_400_000_000_000_000n, max: 4_100_000_000_000_000n },
          ethBalance: 20_000_000_000_000_000n
        }}
        onConfirmFee={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/offers/ethereum-cancelled',
    title: 'An offer on Ethereum, cancelled',
    shows: ['Offer cancelled', 'Nobody can accept it any more'],
    render: () => <ShopOfferCancelled onClose={noop} />
  },
  {
    id: 'shop/offers/ethereum-unauthorized',
    title: 'Over My items, Bids: the open offers are no longer authorized in full',
    shows: ["Some of your offers can't be accepted", 'Authorize again'],
    render: () => <ShopOffersUnauthorized total="180" onOpen={noop} />
  },
  {
    id: 'shop/offers/ethereum-approve-again',
    title: 'Authorizing the open offers again, after a purchase used their MANA',
    shows: ['Authorize your offers again', 'stays in your account'],
    render: () => (
      <ShopApproveOffers
        total="180"
        contract={{ name: 'the Marketplace', href: 'https://etherscan.io/' }}
        funds={held(0n, 20_000_000_000_000_000n).funds}
        onRetry={noop}
        onConfirm={noop}
        onClose={noop}
      />
    )
  },
  {
    id: 'shop/ethereum/review-open-offers',
    title: 'A purchase that uses the MANA authorized for open offers',
    shows: ['in My items, under Bids'],
    render: () => (
      <ShopEthereumReview
        item={OFFERED}
        spender="the Marketplace"
        price={12_000n * 10n ** 18n}
        fee={{ likely: FEE.likelyFee, max: FEE.maxFee }}
        steps={['buy']}
        openOffers={180n * 10n ** 18n}
        onConfirm={noop}
        onClose={noop}
      />
    )
  }
]

/** The two steps in the dialog that asks for the action, over its one button, which loads while the step is under way. */
const inSteps = (
  title: string,
  button: string,
  steps: ShopAuthorizeStepsProps,
  balance?: string
) => (
  <Modal
    layout="titled"
    title={title}
    subtitle={balance && `MANA balance: ${balance}`}
    closeButton={steps.busy === undefined}
    onClose={noop}
    actions={
      <Button
        size="xl"
        viewport="responsive"
        style={{ width: '100%' }}
        loading={steps.busy !== undefined}
        onClick={noop}
      >
        {button}
      </Button>
    }
  >
    <ShopAuthorizeSteps {...steps} />
  </Modal>
)
const MARKETPLACE = { name: 'Decentraland Marketplace', href: TX }
const RENTALS = { name: 'Decentraland Rentals contract', href: TX }
const BUY_STEPS = { label: "Your purchase's steps", action: 'Buy', settingsHref: '#settings' }
const SELL_STEPS = { label: "Your sale's steps", action: 'Accept', settingsHref: '#settings' }

/** Authorize, then the action: a purchase with MANA, which one press takes through both, and an offer accepted. */
const SHOP_STEPS: readonly CaptureView[] = [
  {
    id: 'shop/steps/buy-authorizing',
    title: 'Buying with MANA: the wallet asked to authorize it, the first step',
    shows: ['Complete your purchase', 'Authorize MANA', 'Authorize 3,500 MANA in your wallet'],
    render: () =>
      inSteps(
        'Complete your purchase',
        'Authorize',
        {
          ...BUY_STEPS,
          at: 'authorize',
          permission: {
            of: 'mana',
            network: 'ethereum',
            for: 'purchase',
            total: '3,500',
            contract: MARKETPLACE,
            chain: 'Ethereum',
            networkFee: true
          },
          busy: 'Authorize 3,500 MANA in your wallet, then wait for Ethereum to confirm it. The purchase comes next.'
        },
        '5,000'
      )
  },
  {
    id: 'shop/steps/buy-two-contracts',
    title:
      'Buying with MANA: the first of the two contracts a purchase needs authorized, which later ones use too',
    shows: [
      'Authorize MANA (1 of 2)',
      'Only the first time for this contract',
      'This purchase takes'
    ],
    render: () =>
      inSteps(
        'Complete your purchase',
        'Authorize',
        {
          ...BUY_STEPS,
          at: 'authorize',
          permission: {
            of: 'mana',
            network: 'polygon',
            for: 'purchases',
            count: { number: 1, total: 2 },
            total: '36',
            contract: MARKETPLACE,
            chain: 'Polygon'
          }
        },
        '1,250'
      )
  },
  {
    id: 'shop/steps/buying',
    title: 'Buying with MANA: the wallet asked for the purchase, the second step',
    shows: [
      'Buy Parcel 12,-4',
      'Now confirm the purchase in your wallet',
      'Waiting for your wallet…'
    ],
    render: () =>
      inSteps(
        'Complete your purchase',
        'Buy',
        {
          ...BUY_STEPS,
          at: 'action',
          title: 'Buy Parcel 12,-4',
          lead: 'MANA authorized. Now confirm the purchase in your wallet: Parcel 12,-4 for 3,500 MANA.',
          unless: 'buy',
          busy: 'Waiting for your wallet…'
        },
        '5,000'
      )
  },
  {
    id: 'shop/steps/accept-authorize',
    title: "Accepting an offer: authorizing the collection's items, the first step",
    shows: ['Authorize the sale', 'on Polygon to transfer your items of this collection'],
    render: () =>
      inSteps('Accept offer', 'Authorize', {
        ...SELL_STEPS,
        at: 'authorize',
        permission: { of: 'collection', contract: MARKETPLACE, chain: 'Polygon' }
      })
  },
  {
    id: 'shop/steps/accept-authorize-ethereum',
    title: "Accepting an offer on Ethereum: authorizing the collection's items has a network fee",
    shows: ['Authorize the sale', 'Nothing is sold yet: you only pay the network fee.'],
    render: () =>
      inSteps('Accept offer', 'Authorize', {
        ...SELL_STEPS,
        at: 'authorize',
        permission: { of: 'collection', contract: MARKETPLACE, chain: 'Ethereum', networkFee: true }
      })
  },
  {
    id: 'shop/steps/accept-authorize-no-settings',
    title:
      "Accepting an offer on Ethereum from an account that can't turn a permission off yet: the step names the item",
    shows: [
      'Authorize the sale',
      "Green Hoodie isn't sold yet",
      "You can't turn it off from the Shop yet."
    ],
    render: () =>
      inSteps('Accept offer', 'Authorize', {
        ...SELL_STEPS,
        settingsHref: null,
        at: 'authorize',
        permission: {
          of: 'collection',
          item: <strong>Green Hoodie</strong>,
          contract: MARKETPLACE,
          chain: 'Ethereum',
          networkFee: true
        }
      })
  },
  {
    id: 'shop/steps/rent-authorize',
    title: 'Putting a parcel up for rent: authorizing the Rentals contract',
    shows: ['Authorize the rental', 'Nothing is rented yet: you only pay the network fee.'],
    render: () =>
      inSteps('List for rent', 'Authorize', {
        label: "The rental's steps",
        action: 'Sign',
        settingsHref: null,
        at: 'authorize',
        permission: {
          of: 'rentals',
          rents: 'parcel',
          contract: RENTALS,
          chain: 'Ethereum',
          networkFee: true
        }
      })
  },
  {
    id: 'shop/steps/accept',
    title: 'Accepting an offer: the second step',
    shows: ['Accept the offer', "even if you don't accept this offer"],
    render: () =>
      inSteps('Accept offer', 'Accept offer', {
        ...SELL_STEPS,
        at: 'action',
        title: 'Accept the offer',
        lead: 'Authorized. Confirm to sell Green Hoodie for 10 MANA.',
        unless: 'accept this offer'
      })
  }
]

export const CAPTURE_VIEWS: readonly CaptureView[] = [
  ...SHOP_ETHEREUM,
  ...SHOP_OFFERS,
  ...SHOP_STEPS
]
