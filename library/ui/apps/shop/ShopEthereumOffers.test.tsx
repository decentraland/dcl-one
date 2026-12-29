import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ShopApproveOffers, ShopOffersUnauthorized } from './ShopApproveOffers'
import { ShopCancelOffer } from './ShopCancelOffer'
import { ShopEthereumNotice } from './ShopEthereumNotice'
import { ShopEthereumReview } from './ShopEthereumReview'
import { ShopEthereumSend, type ShopEthereumRefusal, type ShopEthereumSendState } from './ShopEthereumSend'
import type { ShopEthereumFunds } from './shopEthereumFunds'

const MANA = 10n ** 18n
const noop = () => undefined
/** An account with no MANA, which neither an authorization nor a cancel takes. */
const withEth = (balance: bigint): ShopEthereumFunds => ({ mana: { needed: 180n * MANA, balance: 0n }, eth: { likelyFee: 10n ** 15n, maxFee: 2n * 10n ** 15n, balance } })
const ETH = 10n ** 18n

describe.each([
  {
    what: 'ShopCancelOffer',
    confirm: 'Cancel the offer',
    back: 'Keep it',
    show: (props: { funds: ShopEthereumFunds | 'checking'; onConfirm(): void; onClose(): void }) => (
      <ShopCancelOffer item={{ name: 'Parcel 1,2', kind: 'LAND' }} offered="120 MANA" expires="December 23" onRetry={noop} {...props} />
    )
  },
  {
    what: 'ShopApproveOffers',
    confirm: 'Authorize',
    back: 'Not now',
    show: (props: { funds: ShopEthereumFunds | 'checking'; onConfirm(): void; onClose(): void }) => (
      <ShopApproveOffers total="180" contract={{ name: 'the Marketplace', href: 'https://example.com/' }} onRetry={noop} {...props} />
    )
  }
])('$what', ({ confirm, back, show }) => {
  it('should ask for the ETH of its fee alone, and go on only with it', () => {
    const onConfirm = vi.fn()
    const { rerender } = render(show({ funds: withEth(ETH), onConfirm, onClose: noop }))
    expect(screen.queryByText('MANA on Ethereum')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: confirm }))
    expect(onConfirm).toHaveBeenCalledOnce()
    for (const funds of [withEth(0n), 'checking'] as const) {
      rerender(show({ funds, onConfirm, onClose: noop }))
      expect(screen.getByRole('button', { name: confirm })).toHaveAttribute('aria-disabled', 'true')
      fireEvent.click(screen.getByRole('button', { name: confirm }))
    }
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('should leave everything as it is otherwise', () => {
    const onClose = vi.fn()
    const onConfirm = vi.fn()
    render(show({ funds: withEth(ETH), onConfirm, onClose }))
    fireEvent.click(screen.getByRole('button', { name: back }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
  })
})

describe('ShopCancelOffer', () => {
  it('should say what the free way out is', () => {
    render(<ShopCancelOffer item={{ name: 'Parcel 1,2', kind: 'LAND' }} offered="120 MANA" expires="December 23" funds={withEth(ETH)} onRetry={noop} onConfirm={noop} onClose={noop} />)
    expect(screen.getByTestId('cancel-offer')).toHaveTextContent('the offer ends by itself on December 23, at no cost')
  })
})

describe('ShopApproveOffers', () => {
  it('should name the most the contract may take, and link to it', () => {
    render(<ShopApproveOffers total="180" contract={{ name: 'the Marketplace', href: 'https://example.com/' }} funds={withEth(ETH)} onRetry={noop} onConfirm={noop} onClose={noop} />)
    expect(screen.getByTestId('approve-offers')).toHaveTextContent('take up to 180 MANA')
    expect(screen.getByRole('link', { name: 'the Marketplace (opens in a new tab)' })).toHaveAttribute('href', 'https://example.com/')
  })
})

describe('ShopEthereumReview over open offers', () => {
  const review = (openOffers?: bigint) => (
    <ShopEthereumReview item={{ name: 'Parcel 1,2', kind: 'LAND' }} spender="the Marketplace" price={120n * MANA} fee={{ likely: 1n, max: 2n }} steps={['buy']} openOffers={openOffers} onConfirm={noop} onClose={noop} />
  )

  it('should say that the purchase uses their authorization, and where to give it again', () => {
    const { rerender } = render(review(180n * MANA))
    const note = screen.getByText(/open offers \(/)
    expect(note).toHaveTextContent('open offers (180 MANA). To keep')
    expect(note).toHaveTextContent('in My items, under Bids')
    rerender(review())
    expect(screen.queryByText(/open offers/)).not.toBeInTheDocument()
  })
})

describe('ShopEthereumSend, once what was authorized before was cleared and paid for', () => {
  const HALF = [{ step: 'approve', state: 'waiting', cleared: true, fee: 4n * 10n ** 14n }] as const
  const LEFT = "Until the authorization goes through, sellers can't accept the offers you have open."

  it.each(['offer', 'approval', 'purchase', 'rent'] as const)('should say that it was paid, and what that leaves, when a %s stops there', (purpose) => {
    const { rerender } = render(<ShopEthereumSend purpose={purpose} state={{ kind: 'fee-moved', steps: HALF, confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n }} onConfirmFee={noop} onClose={noop} />)
    const dialog = screen.getByRole('dialog')
    const says = () => {
      expect(dialog).not.toHaveTextContent(/nothing was (sent|charged)/i)
      expect(dialog).toHaveTextContent('0.0004 ETH')
      // A purchase's and a rental's authorization are for other contracts than the one open offers count on.
      if (purpose === 'purchase' || purpose === 'rent') expect(dialog).not.toHaveTextContent(LEFT)
      else expect(dialog).toHaveTextContent(LEFT)
    }
    says()
    rerender(<ShopEthereumSend purpose={purpose} state={{ kind: 'failed', reason: 'rejected', steps: HALF }} onClose={noop} />)
    says()
  })

  it('should not speak of open offers when a rental whose authorization was cleared is refused', () => {
    render(<ShopEthereumSend purpose="rent" state={{ kind: 'failed', reason: 'rejected', cause: 'listing-ended', steps: [...HALF, { step: 'rent', state: 'waiting' }] }} onClose={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent("This listing isn't valid any more, so it can't be rented.")
    expect(screen.getByRole('dialog')).not.toHaveTextContent(LEFT)
  })

  it('should know it without its fee, which a receipt may leave out', () => {
    render(<ShopEthereumSend purpose="approval" state={{ kind: 'failed', reason: 'rejected', steps: [{ step: 'approve', state: 'waiting', cleared: true }] }} onClose={noop} />)
    expect(screen.getByRole('dialog')).toHaveTextContent(LEFT)
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/nothing was charged/i)
  })

  it.each([
    ['turned down', 'reverted', 'failed'],
    ['replaced by another transaction', 'dropped', 'waiting']
  ] as const)('should say what it leaves when the new authorization was %s, only if the old one was cleared', (_how, reason, state) => {
    const { rerender } = render(<ShopEthereumSend purpose="approval" state={{ kind: 'failed', reason, steps: [{ step: 'approve', state, cleared: true }] }} onClose={noop} />)
    expect(screen.getByRole('dialog')).toHaveTextContent(LEFT)
    rerender(<ShopEthereumSend purpose="approval" state={{ kind: 'failed', reason, steps: [{ step: 'approve', state }] }} onClose={noop} />)
    expect(screen.getByRole('dialog')).not.toHaveTextContent(LEFT)
  })

  it('should still say that nothing was charged when nothing was sent', () => {
    render(<ShopEthereumSend purpose="offer" state={{ kind: 'failed', reason: 'rejected', steps: [{ step: 'approve', state: 'waiting' }] }} onClose={noop} />)
    expect(screen.getByRole('dialog')).toHaveTextContent('Nothing was charged.')
    expect(screen.getByRole('dialog')).not.toHaveTextContent(LEFT)
  })
})

describe('ShopEthereumNotice for offers', () => {
  it.each(['waits', 'history'] as const)('should not speak of buying when an offer is stopped by %s', (reason) => {
    const { rerender } = render(<ShopEthereumNotice reason={reason} onClose={noop} />)
    expect(screen.getByRole('dialog')).toHaveTextContent(/buy|your purchases/)
    rerender(<ShopEthereumNotice forOffers reason={reason} onClose={noop} />)
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/buy|your purchases/)
  })
})

it('should say of an acceptance that met too many lost tries that they were for the item, with no new try', () => {
  render(<ShopEthereumSend purpose="accept" state={{ kind: 'failed', reason: 'rejected', cause: 'too-many-tries', steps: [] }} onTryAgain={noop} onClose={noop} />)
  expect(screen.getByRole('status')).toHaveTextContent(
    'You already tried to sell or transfer this item several times, and one of those tries may still go through, so nothing was sent. Nothing was charged. If none of them does, you can accept this offer once another transaction from your account goes through.'
  )
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
})

it('should say that nothing more was sent, and not that nothing was charged, once a step of the acceptance was turned down before too many lost tries stopped it', () => {
  render(
    <ShopEthereumSend
      purpose="accept"
      state={{ kind: 'failed', reason: 'rejected', cause: 'too-many-tries', steps: [{ step: 'allow', state: 'failed', fee: 10n ** 14n }, { step: 'accept', state: 'waiting' }] }}
      onClose={noop}
    />
  )
  expect(screen.getByRole('status')).toHaveTextContent(
    "You've already tried to sell or transfer this item several times, and one of those tries may still go through, so nothing more was sent. If none does, you can accept this offer once another transaction from your account goes through."
  )
  expect(screen.getByRole('status')).not.toHaveTextContent(/Nothing was charged|nothing was sent/)
})

describe('ShopOffersUnauthorized', () => {
  it('should offer to authorize them, or to see where that stands once sent', () => {
    const onOpen = vi.fn()
    const { rerender } = render(<ShopOffersUnauthorized total="180" onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'Authorize again' }))
    rerender(<ShopOffersUnauthorized total="180" sent onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'View status' }))
    expect(onOpen).toHaveBeenCalledTimes(2)
  })
})

describe('ShopEthereumSend, by what is sent', () => {
  it.each([
    ['offer', 'approve', 'Authorizing your MANA', "Your offer wasn't sent", "Your offer wasn't sent and your MANA wasn't spent."],
    ['approval', 'approve', 'Authorizing your MANA', "Your MANA wasn't authorized", "Your MANA wasn't spent."],
    ['cancel', 'cancel', 'Cancelling your offer', "Your offer wasn't cancelled", 'so your offer is still open.'],
    ['unlist', 'unlist', 'Removing your listing', "Your listing wasn't removed", "so your listing wasn't removed."],
    ['take-back', 'take-back', 'Claiming your LAND back', "Your LAND wasn't claimed back", 'so your LAND is still in the Rentals contract.'],
    ['allow', 'allow', 'Authorizing the marketplace', "The marketplace wasn't authorized", "so the marketplace can't move your items."],
    ['allow-rentals', 'allow-rentals', 'Authorizing the Rentals contract', "The Rentals contract wasn't authorized", "so your LAND can't be listed for rent yet."],
    ['accept', 'accept', 'Accepting the offer', "The offer wasn't accepted", "so the item wasn't sold."],
    ['transfer', 'transfer', 'Transfer in progress', "The transfer didn't go through", "so it didn't go to that address."]
  ] as const)('should name it in the title for %s and say what its failure leaves', (purpose, step, sending, failed, left) => {
    const { rerender } = render(<ShopEthereumSend purpose={purpose} state={{ kind: 'sending', steps: [{ step, state: 'waiting' }] }} onClose={noop} />)
    expect(screen.getByRole('dialog', { name: sending })).not.toHaveTextContent(/purchase/i)
    rerender(<ShopEthereumSend purpose={purpose} state={{ kind: 'failed', reason: 'reverted', steps: [{ step, state: 'failed', fee: 1n }] }} onClose={noop} />)
    const dialog = screen.getByRole('dialog', { name: failed })
    expect(dialog).toHaveTextContent(left)
    expect(dialog).not.toHaveTextContent(/purchase/i)
  })

  it.each([
    ['allow', "The network turned the authorization down, so the marketplace can't move your items."],
    ['allow-rentals', "The network turned the authorization down, so your LAND can't be listed for rent yet."]
  ] as const)('should call it the authorization, as its step does, all along for %s', (step, turnedDown) => {
    const page = (state: ShopEthereumSendState) => <ShopEthereumSend purpose={step} state={state} onClose={noop} />
    const { rerender } = render(page({ kind: 'sending', steps: [{ step, state: 'waiting' }] }))
    const says = (text: string) => {
      expect(screen.getByRole('dialog')).toHaveTextContent(text)
      expect(screen.getByRole('dialog')).not.toHaveTextContent(/permission/i)
    }
    says('keep this open until the authorization is sent.')
    rerender(page({ kind: 'unconfirmed' }))
    says("Ethereum hasn't confirmed the authorization yet.")
    rerender(page({ kind: 'failed', reason: 'reverted', steps: [{ step, state: 'failed', fee: 1n }] }))
    says(turnedDown)
  })
})

describe('ShopEthereumSend for a transfer', () => {
  const ANA = `0x${'a7'.repeat(20)}`
  const failed = (state: Partial<Extract<ShopEthereumSendState, { kind: 'failed' }>>, wentTo?: string) =>
    render(<ShopEthereumSend purpose="transfer" wentTo={wentTo} state={{ kind: 'failed', reason: 'rejected', steps: [], ...state } as ShopEthereumSendState} onClose={noop} />)

  it.each([
    ['moved', "This isn't in your account anymore, so nothing was sent."],
    ['cannot-receive', "The contract at that address can't receive this, so nothing was sent."],
    ['estate-empty', "An Estate with no parcels can't be transferred, so nothing was sent."],
    ['estate-changed', "This Estate's parcels changed since you reviewed it, so nothing was sent."]
  ] as const)('should say why it was refused as %s', (cause, text) => {
    failed({ cause })
    expect(screen.getByRole('status')).toHaveTextContent(text)
  })

  it('should say that its earlier tries may still go through, and what that leaves, with no new try', () => {
    render(
      <ShopEthereumSend
        purpose="transfer"
        stillOut={[ANA, `0x${'b8'.repeat(20)}`]}
        state={{ kind: 'failed', reason: 'rejected', cause: 'too-many-tries', steps: [] }}
        onClose={noop}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'You already tried to sell or transfer this several times and one of those tries may still go through, so nothing was sent. Nothing was charged. If one does, it goes to the address you chose then, or to the buyer if it was a sale. If not, you can send it again once another transaction from your account goes through.'
    )
    expect(screen.getByRole('status')).not.toHaveTextContent(/can still go through/)
  })

  it('should say, as the fee of an acceptance moves, that the earlier send it replaces can still go through', () => {
    const moved = { kind: 'fee-moved' as const, steps: [{ step: 'accept' as const, state: 'waiting' as const }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n }
    const { container, rerender } = render(<ShopEthereumSend purpose="accept" state={{ ...moved, replaces: true }} onConfirmFee={noop} onClose={noop} />)
    expect(container.ownerDocument.body).toHaveTextContent(
      "This try wasn't sent. An earlier sale or transfer of this item hasn't shown up on the network. Confirming this fee replaces it, but the earlier one could still go through instead."
    )
    rerender(<ShopEthereumSend purpose="accept" state={moved} onConfirmFee={noop} onClose={noop} />)
    expect(container.ownerDocument.body).toHaveTextContent('Nothing was sent and nothing was charged.')
  })

  it("should say that the address is one of Decentraland's contracts, with no new try at it", () => {
    failed({ cause: 'decentraland-contract' })
    expect(screen.getByRole('status')).toHaveTextContent(
      "That address is one of Decentraland's contracts and what you send to it can be lost, so nothing was sent. Nothing was charged."
    )
    expect(screen.getByRole('status')).not.toHaveTextContent(/can't receive/)
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it.each([
    ['refused', { cause: 'moved' }],
    ['dropped', { reason: 'dropped', steps: [{ step: 'transfer', state: 'waiting' }] }]
  ] as const)('should say who an earlier one took it to when this one is %s, and not that nothing was sent', (_, state) => {
    failed(state as never, ANA)
    expect(screen.getByRole('status')).toHaveTextContent(`Your earlier transfer already took it to ${ANA}, so this one didn't go through.`)
    expect(screen.getByRole('status')).not.toHaveTextContent(/nothing/i)
  })

  describe('with an earlier one that can still go through', () => {
    const BETO = `0x${'b8'.repeat(20)}`
    const out = (state: object, stillOut: string[]) =>
      render(<ShopEthereumSend purpose="transfer" stillOut={stillOut} state={{ kind: 'failed', reason: 'rejected', steps: [], ...state } as ShopEthereumSendState} onClose={noop} />)

    it.each([
      ['with no cause', {}, 'This try was stopped before it was sent.'],
      ['with one', { cause: 'cannot-receive' }, "The contract at that address can't receive this, so this try wasn't sent."]
    ] as const)('should say that this try stopped, %s, and who the earlier one is for', (_, state, why) => {
      out(state, [ANA])
      expect(screen.getByRole('status')).toHaveTextContent(`${why} What you sent before to ${ANA} can still go through.`)
      expect(screen.getByRole('status')).not.toHaveTextContent(/nothing/i)
    })

    it("should say that nothing more was sent, not that the transfer wasn't, when a NAME's record step went before this try was refused", () => {
      out({ cause: 'cannot-receive', steps: [{ step: 'record', state: 'confirmed', fee: 10n ** 14n }, { step: 'transfer', state: 'waiting' }] }, [BETO])
      expect(screen.getByRole('status')).toHaveTextContent(`The contract at that address can't receive this, so nothing more was sent. What you sent before to ${BETO} can still go through.`)
      expect(screen.getByRole('status')).not.toHaveTextContent(/transfer wasn't sent|try wasn't sent/)
    })

    it('should say what a NAME left halfway is left with, and that nothing more went after its record step, with an earlier transfer still out', () => {
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillOut={[ANA]}
          stillHeld
          stillGiven
          halfway
          state={{ kind: 'failed', reason: 'rejected', steps: [{ step: 'record', state: 'confirmed', fee: 10n ** 14n }, { step: 'transfer', state: 'waiting' }] }}
          onClose={noop}
        />
      )
      expect(screen.getByRole('status')).toHaveTextContent(
        `Nothing more was sent. What you sent before to ${ANA} can still go through. The NAME is still yours, but the other account already decides where it points. Trying again takes one step.`
      )
      expect(screen.getByRole('status')).not.toHaveTextContent(/transfer (wasn't sent|was stopped)/)
    })

    it('should say it of a one-step try too, when neither could be read', () => {
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillOut={[ANA]}
          stillHeld={null}
          stillGiven={null}
          halfway
          state={{ kind: 'failed', reason: 'rejected', steps: [{ step: 'transfer', state: 'waiting' }] }}
          onClose={noop}
        />
      )
      expect(screen.getByRole('status')).toHaveTextContent(
        `This try was stopped before it was sent. What you sent before to ${ANA} can still go through. We couldn't check who has the NAME or who controls it now.`
      )
    })

    it.each([
      ['changed', false],
      ["couldn't be read", null]
    ] as const)('should say once that control of a NAME changed, and keep what a new try takes, when who controls it %s', (_, stillGiven) => {
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillOut={[BETO]}
          stillHeld
          stillGiven={stillGiven}
          halfway
          state={{ kind: 'failed', reason: 'rejected', cause: 'record-moved', steps: [{ step: 'transfer', state: 'waiting' }] }}
          onClose={noop}
        />
      )
      expect(screen.getByRole('status')).toHaveTextContent(
        `Control of the NAME changed after it was handed over, so this try wasn't sent. What you sent before to ${BETO} can still go through. The NAME is still yours. Trying again hands over control first.`
      )
      expect(screen.getByRole('status')).not.toHaveTextContent(/control of it changed|couldn't check/)
    })

    it('should name each of them', () => {
      out({}, [BETO, ANA])
      expect(screen.getByRole('status')).toHaveTextContent(`What you sent before to ${BETO} and to ${ANA} can still go through.`)
    })

    it('should not say that it can once the token left', () => {
      out({ cause: 'moved' }, [ANA])
      expect(screen.getByRole('status')).toHaveTextContent("This isn't in your account anymore, so this try wasn't sent.")
      expect(screen.getByRole('status')).not.toHaveTextContent(/nothing|can still/i)
    })

    it('should say it when the fee went up', () => {
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillOut={[ANA]}
          state={{ kind: 'fee-moved', steps: [{ step: 'transfer', state: 'waiting' }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n }}
          onConfirmFee={noop}
          onClose={noop}
        />
      )
      expect(screen.getByRole('status')).toHaveTextContent(`This try wasn't sent. What you sent before to ${ANA} can still go through.`)
      expect(screen.getByRole('status')).not.toHaveTextContent(/nothing/i)
    })
  })

  it('should say of a lost one that only one of the two can go through', () => {
    render(<ShopEthereumSend purpose="transfer" state={{ kind: 'unconfirmed' }} onTryAgain={noop} onClose={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent("Ethereum doesn't have your transfer anymore")
    expect(screen.getByRole('status')).toHaveTextContent('only one of the two can go through.')
  })

  describe('of a NAME whose record went first', () => {
    const given = { step: 'record', state: 'confirmed', fee: 10n ** 14n } as const
    const LEFT = 'The NAME is still yours, but the other account already decides where it points. Trying again takes one step.'
    const halfway = (state: object, stillHeld: boolean | null, stillGiven: boolean | null = true, left = true) =>
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillHeld={stillHeld}
          stillGiven={stillGiven}
          halfway={left}
          state={{ kind: 'failed', reason: 'rejected', steps: [], ...state } as ShopEthereumSendState}
          onClose={noop}
        />
      )
    const feeMoved = (stillGiven: boolean | null) =>
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillHeld
          stillGiven={stillGiven}
          state={{ kind: 'fee-moved', steps: [given, { step: 'transfer', state: 'waiting' }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n }}
          onConfirmFee={noop}
          onClose={noop}
        />
      )

    it.each([
      ['turned down', { reason: 'reverted', steps: [given, { step: 'transfer', state: 'failed', fee: 10n ** 14n }] }, "The network turned the transfer down, so it didn't go to that address."],
      ['stopped', { steps: [given, { step: 'transfer', state: 'waiting' }] }, 'The transfer was stopped before it was sent.']
    ] as const)('should say that it is still theirs and what is left when the NAME is %s', (_, state, why) => {
      halfway(state, true)
      expect(screen.getByRole('status')).toHaveTextContent(`${why} ${LEFT}`)
      expect(screen.getByText('ENS record handed over')).toBeInTheDocument()
    })

    it.each([
      [false, "The NAME isn't in your account anymore."],
      [null, 'The other account already decides where the NAME points.']
    ] as const)('should say whose it is only as it was read (%s)', (stillHeld, text) => {
      halfway({ reason: 'reverted', steps: [given, { step: 'transfer', state: 'failed' }] }, stillHeld)
      expect(screen.getByRole('status')).toHaveTextContent(text)
      expect(screen.getByRole('status')).not.toHaveTextContent(/still yours/)
    })

    it.each([
      ['it moved', { cause: 'moved', steps: [given, { step: 'transfer', state: 'waiting' }] }],
      ['another transaction took its place', { reason: 'dropped', steps: [given, { step: 'transfer', state: 'waiting' }] }]
    ] as const)('should not say whose it is when %s', (_, state) => {
      failed(state as never)
      expect(screen.getByRole('status')).not.toHaveTextContent(/still yours/)
    })

    it.each([
      [true, 'Control of the NAME changed after it was handed over, so the transfer wasn\'t sent. The NAME is still yours. Trying again hands over control first.'],
      [null, 'Control of the NAME changed after it was handed over, so the transfer wasn\'t sent. Trying again hands over control first.']
    ] as const)('should say that a new try hands control over again when it left the recipient (%s)', (stillHeld, text) => {
      halfway({ cause: 'record-moved', steps: [given, { step: 'transfer', state: 'waiting' }] }, stillHeld, false)
      expect(screen.getByRole('status')).toHaveTextContent(text)
      expect(screen.getByRole('status')).not.toHaveTextContent(/already decides/)
    })

    it('should say whose it is, with no new try, when its own step met too many lost tries', () => {
      halfway({ cause: 'too-many-tries', steps: [given, { step: 'transfer', state: 'waiting' }] }, true)
      expect(screen.getByRole('status')).toHaveTextContent(
        'You already tried to sell or transfer this several times and one of those tries may still go through, so the transfer wasn\'t sent. If one does, it goes to the address you chose then, or to the buyer if it was a sale. If not, you can send it again once another transaction from your account goes through. The NAME is still yours, but the other account already decides where it points.'
      )
      expect(screen.getByRole('status')).not.toHaveTextContent(/Trying again/)
    })

    it('should offer no new try either for a one-step try that met too many lost tries', () => {
      halfway({ cause: 'too-many-tries', steps: [{ step: 'transfer', state: 'waiting' }] }, true)
      expect(screen.getByRole('status')).toHaveTextContent(/^You already tried to sell or transfer this several times/)
      expect(screen.getByRole('status')).toHaveTextContent(/The NAME is still yours, but the other account already decides where it points\.$/)
      expect(screen.getByRole('status')).not.toHaveTextContent(/Trying again/)
    })

    it.each([
      ['too many lost tries', 'too-many-tries', [{ step: 'transfer', state: 'waiting' }], false, 'The NAME is still yours, but control of it changed.'],
      ['too many lost tries once it was handed over', 'too-many-tries', [given, { step: 'transfer', state: 'waiting' }], false, 'The NAME is still yours, but control of it changed after it was handed over.'],
      ["an address that can't receive it", 'cannot-receive', [given, { step: 'transfer', state: 'waiting' }], true, 'The NAME is still yours, but the other account already decides where it points.']
    ] as const)('should offer no new try for %s, whatever was read of the NAME', (_, cause, steps, stillGiven, left) => {
      halfway({ cause, steps }, true, stillGiven)
      expect(screen.getByRole('status')).toHaveTextContent(new RegExp(`${left.replace(/[.]/g, '\\.')}$`))
      expect(screen.getByRole('status')).not.toHaveTextContent(/Trying again/)
    })

    it.each([
      ['its record still theirs', { steps: [given, { step: 'transfer', state: 'waiting' }] }, true, 'The NAME is still yours, but the other account already decides where it points.'],
      ['control moved', { cause: 'record-moved', steps: [given, { step: 'transfer', state: 'waiting' }] }, false, 'The NAME is still yours.']
    ] as const)('should offer no new try while the store waits for another send, %s', (_, state, stillGiven, left) => {
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillHeld
          stillGiven={stillGiven}
          halfway
          waits
          state={{ kind: 'failed', reason: 'rejected', ...state } as ShopEthereumSendState}
          onClose={noop}
        />
      )
      expect(screen.getByRole('status')).toHaveTextContent(new RegExp(`${left.replace(/[.]/g, '\\.')}$`))
      expect(screen.getByRole('status')).not.toHaveTextContent(/Trying again/)
    })

    it('should say to reload the page when the Estate changed since its review', () => {
      render(<ShopEthereumSend purpose="transfer" state={{ kind: 'failed', reason: 'rejected', cause: 'estate-changed', steps: [] }} onClose={noop} />)
      expect(screen.getByRole('status')).toHaveTextContent(
        "This Estate's parcels changed since you reviewed it, so nothing was sent. Nothing was charged. Reload the page to see it as it is now."
      )
    })

    it('should offer to check again, not to try again, while the store waits for another send', () => {
      const checkAgain = vi.fn()
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillHeld
          stillGiven
          halfway
          waits
          state={{ kind: 'failed', reason: 'rejected', steps: [given, { step: 'transfer', state: 'waiting' }] }}
          onCheckAgain={checkAgain}
          onClose={noop}
        />
      )
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
      expect(checkAgain).toHaveBeenCalledOnce()
    })

    it.each([
      ["the transfer wasn't sent.", []],
      [`nothing more was sent. What you sent before to ${ANA} can still go through.`, [ANA]]
    ] as const)('should say that another transaction goes first when the transfer was refused for it (then: "%s")', (then, stillOut) => {
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillHeld
          stillGiven
          halfway
          waits
          stillOut={stillOut}
          state={{ kind: 'failed', reason: 'rejected', cause: 'another-pending', steps: [given, { step: 'transfer', state: 'waiting' }] }}
          txUrl="https://etherscan.io/tx/0xe"
          onCheckAgain={noop}
          onClose={noop}
        />
      )
      expect(screen.getByRole('heading', { name: "The transfer didn't go through" })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent(
        `Another transaction from your account is on its way, so ${then} The NAME is still yours, but the other account already decides where it points.`
      )
      expect(screen.getByRole('status')).not.toHaveTextContent(/stopped before|Trying again/)
      expect(screen.getByRole('link', { name: /View on Etherscan/ })).toHaveAttribute('href', 'https://etherscan.io/tx/0xe')
      expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument()
      expect(screen.getByText('ENS record handed over')).toBeInTheDocument()
    })

    it('should still say that a new try hands control over again when who controls it couldn\'t be read since', () => {
      halfway({ cause: 'record-moved', steps: [given, { step: 'transfer', state: 'waiting' }] }, true, null)
      expect(screen.getByRole('status')).toHaveTextContent(
        "Control of the NAME changed after it was handed over, so the transfer wasn't sent. The NAME is still yours. Trying again hands over control first."
      )
    })

    it.each([
      [
        true,
        [given, { step: 'transfer', state: 'waiting' }],
        "Control of the NAME changed after it was handed over, so the transfer wasn't sent. The NAME is still yours, but the other account already decides where it points. Trying again takes one step."
      ],
      [null, [given, { step: 'transfer', state: 'waiting' }], "Control of the NAME changed after it was handed over, so the transfer wasn't sent. The other account already decides where the NAME points."],
      [
        true,
        [{ step: 'transfer', state: 'waiting' }],
        "Control of the NAME changed after you reviewed this, so nothing was sent. Nothing was charged. The NAME is still yours, but the other account already decides where it points. Trying again takes one step."
      ]
    ] as const)('should say what a new try takes from the last reading when control was back with the recipient by then (held %s)', (stillHeld, steps, text) => {
      halfway({ cause: 'record-moved', steps }, stillHeld, true)
      expect(screen.getByRole('status')).toHaveTextContent(text)
      expect(screen.getByRole('status')).not.toHaveTextContent(/hands over control/)
    })

    it('should offer a new try when the page gives one, and only Done otherwise', () => {
      const onRetry = vi.fn()
      const { unmount } = render(
        <ShopEthereumSend
          purpose="transfer"
          stillHeld
          stillGiven
          state={{ kind: 'failed', reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: 10n ** 14n }] }}
          onRetry={onRetry}
          onClose={noop}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      expect(onRetry).toHaveBeenCalledOnce()
      unmount()
      halfway({ reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: 10n ** 14n }] }, true)
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument()
    })

    it('should say that it is still theirs and what is left when a one-step try fails, its record given before', () => {
      halfway({ reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: 10n ** 14n }] }, true)
      expect(screen.getByRole('status')).toHaveTextContent(`The network turned the transfer down, so it didn't go to that address. ${LEFT}`)
      expect(screen.queryByText('ENS record handed over')).toBeNull()
      // It was mined, and its fee paid.
      expect(screen.getByText('On Ethereum the fee is paid even when a step fails.')).toBeInTheDocument()
      expect(screen.queryByText(/Nothing was charged/)).toBeNull()
    })

    it.each([
      [true, null, "The NAME is still yours. We couldn't check who controls it now."],
      [null, true, 'The other account already decides where the NAME points.'],
      [null, null, "We couldn't check who has the NAME or who controls it now."]
    ] as const)('should say of a one-step try only what was read (held %s, given %s)', (stillHeld, stillGiven, text) => {
      halfway({ reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: 10n ** 14n }] }, stillHeld, stillGiven)
      expect(screen.getByRole('status')).toHaveTextContent(text)
      expect(screen.getByRole('status')).not.toHaveTextContent(/takes one step/)
    })

    it.each([
      [true, 'The NAME is still yours, but control of it changed. Trying again hands over control first.'],
      [null, "Control of the NAME changed. We couldn't check who has the NAME now."]
    ] as const)('should not say that a one-step try handed control over when it changed since (held %s)', (stillHeld, text) => {
      halfway({ reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: 10n ** 14n }] }, stillHeld, false)
      expect(screen.getByRole('status')).toHaveTextContent(text)
      expect(screen.getByRole('status')).not.toHaveTextContent(/handed over/)
    })

    it('should keep saying it was handed over when this try sent the record step', () => {
      halfway({ reason: 'reverted', steps: [given, { step: 'transfer', state: 'failed', fee: 10n ** 14n }] }, true, false)
      expect(screen.getByRole('status')).toHaveTextContent('The NAME is still yours, but control of it changed after it was handed over. Trying again hands over control first.')
    })

    it('should say nothing of a record for a one-step transfer that is no NAME halfway', () => {
      halfway({ reason: 'reverted', steps: [{ step: 'transfer', state: 'failed', fee: 10n ** 14n }] }, null, null, false)
      expect(screen.getByRole('status')).toHaveTextContent("The network turned the transfer down, so it didn't go to that address.")
      expect(screen.getByRole('status')).not.toHaveTextContent(/already decides|still yours|couldn't check/)
    })

    it('should keep the note under a new fee for a one-step try', () => {
      render(
        <ShopEthereumSend
          purpose="transfer"
          stillHeld
          stillGiven
          state={{ kind: 'fee-moved', steps: [{ step: 'transfer', state: 'waiting' }], confirmedMax: 1n, fee: { likely: 2n, max: 3n }, ethBalance: 10n ** 18n }}
          onConfirmFee={noop}
          onClose={noop}
        />
      )
      expect(screen.getByText(LEFT)).toBeInTheDocument()
    })

    it('should not say it was handed over when it was already the other account\'s at the review', () => {
      halfway({ cause: 'record-moved', steps: [{ step: 'transfer', state: 'waiting' }] }, null, null)
      expect(screen.getByRole('status')).toHaveTextContent(
        'Control of the NAME changed after you reviewed this, so nothing was sent. Nothing was charged. Trying again hands over control first.'
      )
      expect(screen.getByRole('status')).not.toHaveTextContent(/handed over/)
    })

    it('should say it too before the new fee is turned away', () => {
      feeMoved(true)
      expect(screen.getByRole('dialog')).toHaveTextContent(LEFT)
    })

    describe('when the other account no longer controls it', () => {
      it.each([
        [true, 'The NAME is still yours, but control of it changed after it was handed over. Trying again hands over control first.'],
        [null, "Control of the NAME changed after it was handed over. We couldn't check who has the NAME now."]
      ] as const)('should say that a new try hands control over again, not that one step is left (%s)', (stillHeld, text) => {
        halfway({ steps: [given, { step: 'transfer', state: 'waiting' }] }, stillHeld, false)
        expect(screen.getByRole('status')).toHaveTextContent(`The transfer was stopped before it was sent. ${text}`)
        expect(screen.getByRole('status')).not.toHaveTextContent(/one step|already decides/)
      })

      it('should say so before the new fee is confirmed', () => {
        feeMoved(false)
        expect(screen.getByRole('dialog')).toHaveTextContent('control of it changed after it was handed over. Trying again hands over control first.')
        expect(screen.getByRole('dialog')).not.toHaveTextContent(/one step|already decides/)
      })
    })

    describe("when who controls it couldn't be read", () => {
      it.each([
        [true, "The NAME is still yours. We couldn't check who controls it now."],
        [null, "We couldn't check who has the NAME or who controls it now."]
      ] as const)('should name no one and no steps left (%s)', (stillHeld, text) => {
        halfway({ reason: 'reverted', steps: [given, { step: 'transfer', state: 'failed' }] }, stillHeld, null)
        expect(screen.getByRole('status')).toHaveTextContent(text)
        expect(screen.getByRole('status')).not.toHaveTextContent(/step|other account|Trying again/)
      })

      it('should say so before the new fee is confirmed', () => {
        feeMoved(null)
        expect(screen.getByRole('dialog')).toHaveTextContent("The NAME is still yours. We couldn't check who controls it now.")
        expect(screen.getByRole('dialog')).not.toHaveTextContent(/one step|already decides/)
      })
    })
  })
})

describe('a listing taken down that somebody bought first', () => {
  it('should say so, and that nothing was charged', () => {
    render(<ShopEthereumSend purpose="unlist" state={{ kind: 'failed', reason: 'rejected', cause: 'bought', steps: [{ step: 'unlist', state: 'waiting' }] }} onClose={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent('Someone already bought it, so nothing was sent. Nothing was charged.')
    expect(screen.getByText('Removing the listing: not sent yet')).toBeInTheDocument()
  })
})

describe('an offer that can no longer be accepted', () => {
  it.each([
    ['offer-ended', 'This offer is no longer available, so nothing was sent. Nothing was charged.'],
    ['bidder-short', "The buyer can't pay this offer right now, so nothing was sent. Nothing was charged."],
    ['moved', "This isn't in your account anymore, so nothing was sent. Nothing was charged."]
  ] as const)('should say why for %s', (cause, text) => {
    render(<ShopEthereumSend purpose="accept" state={{ kind: 'failed', reason: 'rejected', cause, steps: [{ step: 'accept', state: 'waiting' }] }} onClose={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent(text)
  })
})

describe('a rental listing or a LAND that somebody rented first', () => {
  it.each([
    ['unlist', 'Removing the listing: not sent yet'],
    ['take-back', 'Claiming it back: not sent yet']
  ] as const)('should say so for %s, and that nothing was charged', (step, waiting) => {
    render(<ShopEthereumSend purpose={step} state={{ kind: 'failed', reason: 'rejected', cause: 'rented', steps: [{ step, state: 'waiting' }] }} onClose={noop} />)
    expect(screen.getByRole('status')).toHaveTextContent('Someone rented it, so nothing was sent. Nothing was charged.')
    expect(screen.getByText(waiting)).toBeInTheDocument()
  })
})

describe('ShopEthereumSend for a rent', () => {
  const failed = (cause: ShopEthereumRefusal, approved: boolean) =>
    render(
      <ShopEthereumSend
        purpose="rent"
        state={{ kind: 'failed', reason: 'rejected', cause, steps: [{ step: 'approve', state: approved ? 'confirmed' : 'waiting' }, { step: 'rent', state: 'waiting' }] }}
        onClose={noop}
      />
    )

  it.each([
    ['sold', 'Someone else rented it first.'],
    ['listing-ended', "This listing isn't valid any more, so it can't be rented."],
    ['already-rented', "You're already renting this LAND."],
    ['estate-empty', 'This Estate has no parcels, so there is no land to rent.'],
    ['estate-changed', "This Estate's parcels changed since you reviewed it."],
    ['too-large', 'This Estate has too many parcels to rent with this account.'],
    ['reserved', "This listing is for another account, so you can't rent it."]
  ] as const)("should say in a rent's words why it stopped (%s), and that the rental wasn't sent", (cause, text) => {
    failed(cause, false)
    expect(screen.getByRole('status')).toHaveTextContent(`${text} The rental wasn't sent.`)
    expect(screen.getByRole('status')).not.toHaveTextContent(/bought|transferred|authorization stays/)
  })

  it.each([
    ['sold', 'Someone else rented it first.'],
    ['too-large', 'This Estate has too many parcels to rent with this account.']
  ] as const)('should say that the MANA authorization stays once it went through (%s), with no footnote saying it again', (cause, text) => {
    failed(cause, true)
    expect(screen.getByRole('status')).toHaveTextContent(`${text} The rental wasn't sent, and your MANA authorization stays.`)
    expect(screen.getByTestId('ethereum-send')).not.toHaveTextContent(/approval stays|new try skips/)
  })

  const EARLIER = "This is the rental you sent earlier. What you chose now wasn't sent."

  it.each([
    ['on its way', { kind: 'sending', steps: [{ step: 'rent', state: 'sent' }] }],
    ['not confirmed yet', { kind: 'unconfirmed' }]
  ] as const)('should say a rental %s was sent earlier, not just chosen, when it is one', (_, state) => {
    const { rerender } = render(<ShopEthereumSend purpose="rent" state={state} earlier onClose={noop} />)
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent(EARLIER)
    rerender(<ShopEthereumSend purpose="rent" state={state} onClose={noop} />)
    expect(screen.getByTestId('ethereum-send')).not.toHaveTextContent('sent earlier')
  })

  it('should say that trying again rents what was just chosen, once the earlier rental can be replaced', () => {
    render(<ShopEthereumSend purpose="rent" state={{ kind: 'unconfirmed' }} earlier onTryAgain={noop} onClose={noop} />)
    const said = screen.getByTestId('ethereum-send')
    expect(said).toHaveTextContent('This is the rental you sent earlier. To rent what you chose now, try again.')
    expect(said).not.toHaveTextContent("wasn't sent")
  })

  it('should say it of a rental only', () => {
    render(<ShopEthereumSend purpose="purchase" state={{ kind: 'sending', steps: [{ step: 'buy', state: 'sent' }] }} earlier onClose={noop} />)
    expect(screen.getByTestId('ethereum-send')).not.toHaveTextContent('sent earlier')
  })

  it('should say that nothing more was sent, and not that the rental was unsent, once a step was turned down before it stopped', () => {
    render(
      <ShopEthereumSend
        purpose="rent"
        state={{ kind: 'failed', reason: 'rejected', cause: 'sold', steps: [{ step: 'approve', state: 'failed', fee: 10n ** 14n }, { step: 'rent', state: 'waiting' }] }}
        onClose={noop}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Someone else rented it first. Nothing more was sent.')
    expect(screen.getByRole('status')).not.toHaveTextContent(/wasn't sent|authorization stays/)
  })

  it('should still say the MANA authorization stays when the rental itself was turned down after it went through', () => {
    render(
      <ShopEthereumSend
        purpose="rent"
        state={{ kind: 'failed', reason: 'rejected', cause: 'sold', steps: [{ step: 'approve', state: 'confirmed', fee: 10n ** 14n }, { step: 'rent', state: 'failed', fee: 10n ** 14n }] }}
        onClose={noop}
      />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Someone else rented it first. Nothing more was sent.')
    expect(screen.getByTestId('ethereum-send')).toHaveTextContent(
      "On Ethereum the fee is paid even when a step fails. The MANA stays authorized: another rental at the same price or less won't ask for it again."
    )
    expect(screen.getByTestId('ethereum-send')).not.toHaveTextContent(/approval stays|new try skips/)
  })
})
