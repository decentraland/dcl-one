// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ItemListing } from '@/data/lib/creators/listings'
import type { ReviewedOrder } from '@/data/lib/creators/sales'
import type { PreparedOrder } from '../../../hooks/useSales'
import { RemoveListingFlow } from './RemoveListingFlow'
import { Providers, collection, item, makeSession } from './testUtils'

type Callbacks = { onSuccess?: () => void; onError?: (error: unknown) => void }
type Variables = { onSigned?: () => void; prepared?: unknown }
const remove = { mutate: vi.fn<(variables: Variables, callbacks: Callbacks) => void>(), isPending: false }
// What `usePreparedOrder` answers, and the `again` it was last asked with.
let prepared: PreparedOrder = { kind: 'off' }
let asked = 0
vi.mock('../../../hooks/useSales', () => ({
  useRemoveListing: () => remove,
  usePreparedOrder: (_session: unknown, _collection: unknown, _listing: unknown, again: number) => {
    asked = again
    return prepared
  }
}))

const listing: ItemListing = { itemId: '3', tradeId: 'trade-1', currency: 'credits', credits: 50 }
const last = () => remove.mutate.mock.calls[remove.mutate.mock.calls.length - 1]
const ORDER = { trade: { id: 'trade-1' }, address: '0xaa', chainId: 80002 } as unknown as ReviewedOrder

function renderFlow(sessionKind: 'web3' | 'managed' = 'web3') {
  const onClose = vi.fn()
  const view = render(
    <RemoveListingFlow
      item={item}
      collection={collection}
      listing={listing}
      session={makeSession(sessionKind)}
      onClose={onClose}
    />,
    { wrapper: Providers }
  )
  return { onClose, view }
}

beforeEach(() => {
  remove.mutate.mockReset()
  remove.isPending = false
  prepared = { kind: 'off' }
  asked = 0
})

describe('RemoveListingFlow', () => {
  it('asks for confirmation, walks a web3 wallet through the prompt and the mining, then celebrates', async () => {
    const { onClose } = renderFlow()
    expect(screen.getByTestId('remove-listing-modal-description')).toHaveTextContent(item.name)
    await userEvent.click(screen.getByTestId('remove-listing-confirm'))
    expect(screen.getByTestId('remove-listing-pending-label')).toHaveTextContent(/confirm in your wallet/i)
    expect(last()[0]).toMatchObject({ collection, listing })

    await act(async () => last()[0].onSigned?.())
    expect(screen.getByTestId('remove-listing-pending-label')).toHaveTextContent(/removing from sale/i)
    expect(screen.queryByTestId('remove-listing-pending-cancel')).not.toBeInTheDocument()

    await act(async () => last()[1].onSuccess?.())
    expect(screen.getByTestId('success-modal-title')).toHaveTextContent(/removed from sale/i)
    await userEvent.click(screen.getByTestId('success-modal-done'))
    expect(onClose).toHaveBeenCalled()
  })

  it('returns to the confirmation after a cancelled or rejected prompt, and reports other failures', async () => {
    renderFlow()
    await userEvent.click(screen.getByTestId('remove-listing-confirm'))
    await userEvent.click(screen.getByTestId('remove-listing-pending-cancel'))
    expect(screen.getByTestId('remove-listing-modal')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('remove-listing-confirm'))
    await act(async () => last()[1].onError?.({ code: 4001, message: 'User rejected' }))
    expect(screen.getByTestId('remove-listing-modal')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('remove-listing-confirm'))
    await act(async () => last()[1].onError?.(new Error('reverted')))
    expect(screen.getByTestId('sale-error-modal-title')).toHaveTextContent(/remove/i)
    await userEvent.click(screen.getByTestId('sale-error-retry'))
    expect(screen.getByTestId('remove-listing-modal')).toBeInTheDocument()
  })

  it('keeps a social-login creator on the confirmation with a spinning button', async () => {
    prepared = { kind: 'ready', order: ORDER, review: { live: () => true, seen: undefined } }
    const { view } = renderFlow('managed')
    await userEvent.click(screen.getByTestId('remove-listing-confirm'))
    remove.isPending = true
    view.rerender(
      <RemoveListingFlow
        item={item}
        collection={collection}
        listing={listing}
        session={makeSession('managed')}
        onClose={vi.fn()}
      />
    )
    expect(screen.getByTestId('remove-listing-confirm')).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByTestId('remove-listing-pending')).not.toBeInTheDocument()
  })

  describe("when an email account's listing is read before it is taken down", () => {
    const review = { live: () => true, seen: undefined }
    it('should wait for it, saying so, then cancel the order it read, once', async () => {
      prepared = { kind: 'reading' }
      const { view } = renderFlow('managed')
      expect(screen.getByTestId('remove-listing-modal-status')).toHaveTextContent('Checking your listing…')
      expect(screen.getByTestId('remove-listing-confirm')).toBeDisabled()
      expect(screen.getByTestId('remove-listing-cancel')).toBeEnabled()

      prepared = { kind: 'ready', order: ORDER, review }
      view.rerender(<RemoveListingFlow item={item} collection={collection} listing={listing} session={makeSession('managed')} onClose={vi.fn()} />)
      expect(screen.queryByTestId('remove-listing-modal-status')).not.toBeInTheDocument()
      await userEvent.click(screen.getByTestId('remove-listing-confirm'))
      expect(last()[0]).toMatchObject({ prepared: { order: ORDER, review } })
      await userEvent.click(screen.getByTestId('remove-listing-confirm'))
      expect(remove.mutate).toHaveBeenCalledTimes(1)
    })

    it('should read it again after a failed cancellation, and when the sign-in changed', async () => {
      prepared = { kind: 'ready', order: ORDER, review }
      renderFlow('managed')
      await userEvent.click(screen.getByTestId('remove-listing-confirm'))
      await act(async () => last()[1].onError?.(new Error('relay down')))
      expect(asked).toBe(1)
      // Read again under a sign-in that has since changed.
      prepared = { kind: 'ready', order: ORDER, review: { live: () => false, seen: undefined } }
      await userEvent.click(screen.getByTestId('sale-error-retry'))
      await userEvent.click(screen.getByTestId('remove-listing-confirm'))
      expect(remove.mutate).toHaveBeenCalledTimes(1)
      expect(asked).toBe(2)
    })

    it.each<['unread' | 'changed', string, string]>([
      ['unread', 'prepared-order-retry', 'couldn’t check this listing'],
      ['changed', 'prepared-order-refresh', 'This listing changed']
    ])('should send nothing for an order that is %s, offering what to do', async (kind, action, title) => {
      prepared = { kind }
      const { onClose } = renderFlow('managed')
      expect(screen.getByTestId('prepared-order-notice-title')).toHaveTextContent(title)
      await userEvent.click(screen.getByTestId(action))
      if (kind === 'unread') expect([asked, onClose.mock.calls.length]).toEqual([1, 0])
      else expect([asked, onClose.mock.calls.length]).toEqual([0, 1])
      expect(remove.mutate).not.toHaveBeenCalled()
    })

    it('should say an order that is gone is no longer on sale', () => {
      prepared = { kind: 'gone' }
      renderFlow('managed')
      expect(screen.getByTestId('sale-error-modal-description')).toHaveTextContent(/no longer on sale/i)
      expect(remove.mutate).not.toHaveBeenCalled()
    })
  })
})
