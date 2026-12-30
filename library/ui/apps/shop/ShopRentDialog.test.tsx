import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ShopRentDialog, type ShopRentDetails, type ShopRentItem, type ShopRentStep } from './ShopRentDialog'

const ITEM: ShopRentItem = { name: 'Parcel 12,-4', kind: 'LAND', image: '/parcel.png', owner: { name: 'Mamatrax' } }
const DETAILS: ShopRentDetails = { period: '7 days · until Dec 31', total: '14', operator: 'You · 0x8f3c…2a1c' }

const names = () => screen.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent)
const stepNow = () => screen.getByRole('list', { name: "Your rental's steps" }).querySelector('[aria-current="step"]')?.textContent

describe('when the rent dialog shows its periods', () => {
  const periods = (overrides: Partial<Extract<ShopRentStep, { kind: 'periods' }>> = {}): Extract<ShopRentStep, { kind: 'periods' }> => ({
    kind: 'periods',
    periods: [
      { days: 7, total: '14' },
      { days: 30, total: '60' }
    ],
    picked: null,
    onPick: vi.fn(),
    canContinue: false,
    onContinue: vi.fn(),
    ...overrides
  })

  it('should title it with the balance, say what to choose, and show the LAND, its owner and each period', () => {
    render(<ShopRentDialog item={ITEM} step={periods()} balance="200" onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'Rent LAND' })
    expect(dialog).toHaveTextContent('MANA balance: 200')
    expect(within(dialog).getByRole('heading', { name: 'Select dates' })).toBeInTheDocument()
    expect(dialog).toHaveTextContent('Choose how long you want to rent Parcel 12,-4. You pay the whole period now.')
    expect(within(dialog).getByText('Mamatrax')).toBeInTheDocument()
    expect(screen.getAllByRole('radio').map((radio) => radio.closest('label')?.textContent)).toEqual(['7 days · 14 MANA', '30 days · 60 MANA'])
    expect(stepNow()).toContain('Select dates')
    expect(names()).toEqual(['Close', 'Cancel', 'Continue'])
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('should show the ETH balance beside the MANA balance, and either one alone', () => {
    const { rerender } = render(<ShopRentDialog item={ITEM} step={periods()} balance="200" ethBalance="0.05" onClose={() => {}} />)
    const title = () => screen.getByRole('dialog', { name: 'Rent LAND' })
    expect(title()).toHaveTextContent('MANA balance: 200 · ETH balance: 0.05')
    rerender(<ShopRentDialog item={ITEM} step={periods()} ethBalance="0.05" onClose={() => {}} />)
    expect(title()).toHaveTextContent('ETH balance: 0.05')
    expect(title()).not.toHaveTextContent('MANA balance')
    rerender(<ShopRentDialog item={ITEM} step={periods()} balance="200" onClose={() => {}} />)
    expect(title()).not.toHaveTextContent('ETH balance')
  })

  it('should report the period picked, continue only once the page allows it, and close on Cancel', () => {
    const onClose = vi.fn()
    const step = periods()
    const { rerender } = render(<ShopRentDialog item={ITEM} step={step} onClose={onClose} />)
    fireEvent.click(screen.getByRole('radio', { name: '30 days · 60 MANA' }))
    expect(step.onPick).toHaveBeenCalledWith(1)
    const picked = periods({ picked: 1, canContinue: true })
    rerender(<ShopRentDialog item={ITEM} step={picked} onClose={onClose} />)
    expect(screen.getByRole('radio', { name: '30 days · 60 MANA' })).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(picked.onContinue).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('should name an Estate as such', () => {
    render(<ShopRentDialog item={{ name: 'Sunset', kind: 'Estate', detail: 'Estate · 3 parcels' }} step={periods()} onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'Rent Estate' })
    expect(dialog).toHaveTextContent('Estate · 3 parcels')
  })
})

describe('when the rent dialog shows the review', () => {
  it('should list the period, the total and the operator, say what the operator is, and go back or on', () => {
    const step: ShopRentStep = { kind: 'review', details: DETAILS, canContinue: true, onContinue: vi.fn(), onBack: vi.fn() }
    render(<ShopRentDialog item={ITEM} step={step} onClose={() => {}} />)
    const details = screen.getByTestId('rent-details')
    expect(details).toHaveTextContent('Period7 days · until Dec 31')
    expect(details).toHaveTextContent('Total14')
    expect(details).toHaveTextContent('OperatorYou · 0x8f3c…2a1c')
    expect(details).not.toHaveTextContent('Network fee')
    expect(screen.getByRole('note')).toHaveTextContent('The operator is who can build and publish scenes on the LAND.')
    expect(stepNow()).toContain('Review')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(step.onBack).toHaveBeenCalled()
    expect(step.onContinue).toHaveBeenCalled()
  })

  it('should leave out what the operator is while the page has something to act on', () => {
    render(<ShopRentDialog item={ITEM} step={{ kind: 'review', details: DETAILS, hideOperatorNote: true, canContinue: false, onContinue: vi.fn(), onBack: vi.fn() }} notice={<p>ETH is short.</p>} onClose={() => {}} />)
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.getByText('ETH is short.')).toBeInTheDocument()
  })

  it("should offer Change beside the operator, and an email account's network fee, when the page gives them", () => {
    const onChangeOperator = vi.fn()
    const step: ShopRentStep = {
      kind: 'review',
      details: { ...DETAILS, onChangeOperator, fee: 'About 0.0021 ETH (≈ $7.15, up to 0.0064 ETH)' },
      canContinue: true,
      onContinue: vi.fn(),
      onBack: vi.fn()
    }
    render(<ShopRentDialog item={ITEM} step={step} onClose={() => {}} />)
    expect(screen.getByTestId('rent-details')).toHaveTextContent('Network feeAbout 0.0021 ETH (≈ $7.15, up to 0.0064 ETH)')
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(onChangeOperator).toHaveBeenCalled()
  })
})

describe('when the rent dialog asks for the total', () => {
  const confirm = (overrides: Partial<Extract<ShopRentStep, { kind: 'confirm' }>> = {}): Extract<ShopRentStep, { kind: 'confirm' }> => ({
    kind: 'confirm',
    details: DETAILS,
    typed: '',
    onTyped: vi.fn(),
    canContinue: false,
    onContinue: vi.fn(),
    onBack: vi.fn(),
    ...overrides
  })

  it('should take the total typed and continue with it only once it matches', () => {
    const step = confirm()
    const { rerender } = render(<ShopRentDialog item={ITEM} step={step} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Rent LAND' })).toHaveTextContent('Type the total to confirm the price of your rental.')
    expect(stepNow()).toContain('Confirm')
    fireEvent.change(screen.getByLabelText('Enter 14 to confirm'), { target: { value: '14' } })
    expect(step.onTyped).toHaveBeenCalledWith('14')
    fireEvent.submit(screen.getByLabelText('Enter 14 to confirm'))
    expect(step.onContinue).not.toHaveBeenCalled()
    const typed = confirm({ typed: '14', canContinue: true })
    rerender(<ShopRentDialog item={ITEM} step={typed} onClose={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(typed.onContinue).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['approval-and-rent', 'Type the total to confirm. We’ll approve the MANA and pay the rent.'],
    ['rent', 'Type the total to confirm. We’ll pay the rent.']
  ] as const)('should say what Continue sends by itself: %s', (sends, text) => {
    render(<ShopRentDialog item={ITEM} step={confirm({ sends })} onClose={() => {}} />)
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.queryByText('Type the total to confirm the price of your rental.')).toBeNull()
  })

  it('should start with no total each time it opens and once what it waited for ended, and keep what is typed meanwhile', () => {
    const onTyped = vi.fn()
    const kept = confirm({ typed: '14', onTyped })
    const review: ShopRentStep = { kind: 'review', details: DETAILS, canContinue: true, onContinue: vi.fn(), onBack: vi.fn() }
    const show = (step: ShopRentStep) => <ShopRentDialog item={ITEM} step={step} onClose={() => {}} />
    const { rerender } = render(show(kept))
    expect(onTyped.mock.calls).toEqual([['']])
    rerender(show(confirm({ typed: '1', onTyped })))
    rerender(show(kept))
    expect(onTyped).toHaveBeenCalledTimes(1)
    rerender(show(review))
    rerender(show(kept))
    expect(onTyped).toHaveBeenCalledTimes(2)
    rerender(show({ ...kept, busy: 'Checking your MANA allowance…' }))
    expect(onTyped).toHaveBeenCalledTimes(2)
    rerender(show(kept))
    expect(onTyped.mock.calls).toEqual([[''], [''], ['']])
  })

  it('should say what it waits for, and keep the dialog open, while Continue is under way', () => {
    const onClose = vi.fn()
    render(<ShopRentDialog item={ITEM} step={confirm({ typed: '14', canContinue: true, busy: 'Approve MANA for the Rentals contract in your wallet.' })} onClose={onClose} />)
    expect(screen.getByRole('status')).toHaveTextContent('Approve MANA for the Rentals contract in your wallet.')
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    expect(screen.getByLabelText('Enter 14 to confirm')).toBeDisabled()
  })
})

describe('when the rent dialog shows the MANA approval', () => {
  const approval = (confirmed: boolean): Extract<ShopRentStep, { kind: 'approval' }> => ({
    kind: 'approval',
    total: '14',
    balance: '200',
    confirmed,
    txHref: 'https://etherscan.io/tx/0xabc',
    onContinue: vi.fn(),
    onBack: vi.fn()
  })

  it('should say it is still confirming, link its transaction and hold Continue', () => {
    render(<ShopRentDialog item={ITEM} step={approval(false)} onClose={() => {}} />)
    const pay = screen.getByRole('region', { name: 'Pay with MANA' })
    expect(pay).toHaveTextContent('Total14')
    expect(pay).toHaveTextContent('Your balance on Ethereum200')
    expect(within(pay).getByRole('status')).toHaveTextContent('Your MANA approval is still confirming. Once it does, you can finish your rental here.')
    expect(within(pay).getByRole('link', { name: 'View transaction' })).toHaveAttribute('href', 'https://etherscan.io/tx/0xabc')
    expect(stepNow()).toContain('Confirm')
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('should say once it confirmed and continue to the rent', () => {
    const step = approval(true)
    render(<ShopRentDialog item={ITEM} step={step} onClose={() => {}} />)
    expect(screen.getByRole('status')).toHaveTextContent(/^Continue to pay the rent\.$/)
    expect(screen.getByRole('dialog', { name: 'Rent LAND' })).toHaveTextContent('Your MANA is approved.')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(step.onContinue).toHaveBeenCalled()
  })

  it('should say what else to do in the same notice, only while it confirms', () => {
    const { rerender } = render(<ShopRentDialog item={ITEM} step={{ ...approval(false), hint: 'Reload the page.' }} onClose={() => {}} />)
    expect(screen.getByRole('status')).toHaveTextContent(/you can finish your rental here\. Reload the page\.$/)
    rerender(<ShopRentDialog item={ITEM} step={{ ...approval(true), hint: 'Reload the page.' }} onClose={() => {}} />)
    expect(screen.getByRole('status')).toHaveTextContent(/^Continue to pay the rent\.$/)
  })
})

describe('when the rent dialog shows an approval on its way that the tenant goes on from', () => {
  const step = (clearing: boolean): Extract<ShopRentStep, { kind: 'approval' }> => ({ kind: 'approval', total: '14', confirmed: false, clearing, onContinue: vi.fn(), onBack: vi.fn() })

  it('should hold Back and Continue, and still close', () => {
    const onClose = vi.fn()
    render(<ShopRentDialog item={ITEM} step={step(false)} onClose={onClose} />)
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('should say so when it only clears an earlier approval', () => {
    render(<ShopRentDialog item={ITEM} step={step(true)} onClose={() => {}} />)
    expect(screen.getByText('Clearing your earlier MANA approval.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Your earlier MANA approval is still being cleared. Once it is, you can approve the MANA for this rental here.')
    expect(screen.queryByText(/still confirming|Approving the MANA/)).toBeNull()
  })
})

describe('when the rent dialog shows an approval the rent goes on from by itself', () => {
  it('should hold Back, Continue and the close button', () => {
    const step: Extract<ShopRentStep, { kind: 'approval' }> = { kind: 'approval', total: '14', confirmed: false, locked: true, onContinue: vi.fn(), onBack: vi.fn() }
    render(<ShopRentDialog item={ITEM} step={step} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Your MANA approval is still confirming. Your rental is sent as soon as it does.')
  })
})

describe('when the rent dialog shows the rent itself', () => {
  it('should say what it pays for and rent on Rent, which waits while it is under way', () => {
    const step: Extract<ShopRentStep, { kind: 'rent' }> = { kind: 'rent', details: DETAILS, days: 7, canRent: true, onRent: vi.fn(), onBack: vi.fn() }
    const { rerender } = render(<ShopRentDialog item={ITEM} step={step} onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Rent LAND' })).toHaveTextContent('Your MANA is approved. Pay the rent to get Parcel 12,-4 for 7 days.')
    expect(stepNow()).toContain('Rent')
    fireEvent.click(screen.getByRole('button', { name: 'Rent' }))
    expect(step.onRent).toHaveBeenCalled()
    rerender(<ShopRentDialog item={ITEM} step={{ ...step, busy: 'Confirm the rental in your wallet.' }} onClose={() => {}} />)
    expect(screen.getByRole('status')).toHaveTextContent('Confirm the rental in your wallet.')
    expect(screen.getByRole('button', { name: /Rent/ })).toBeDisabled()
    expect(screen.getByText('Renting Parcel 12,-4 for 7 days.')).toBeInTheDocument()
    expect(screen.queryByText(/Pay the rent/)).toBeNull()
  })

  it('should hold Back and Rent once the rental was sent, and still close', () => {
    const onClose = vi.fn()
    const step: Extract<ShopRentStep, { kind: 'rent' }> = { kind: 'rent', details: DETAILS, days: 7, sent: true, canRent: true, onRent: vi.fn(), onBack: vi.fn() }
    render(<ShopRentDialog item={ITEM} step={step} notice={<p>Your rental was sent.</p>} onClose={onClose} />)
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Rent' })).toBeDisabled()
    expect(screen.getByText('Your rental was sent.')).toBeInTheDocument()
    expect(screen.getByText('Renting Parcel 12,-4 for 7 days.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalled()
  })
})

describe('when the rent dialog shows how it ended', () => {
  it('should say until when it is rented, with My LAND and Done', () => {
    const onDone = vi.fn()
    render(<ShopRentDialog item={ITEM} step={{ kind: 'rented', until: 'Dec 31, 2026', myLand: { href: '/shop/my-items/lands' }, onDone }} onClose={() => {}} />)
    const dialog = screen.getByRole('dialog', { name: 'LAND rented!' })
    expect(dialog).toHaveTextContent('Parcel 12,-4 is yours to build on until Dec 31, 2026.')
    expect(within(dialog).getByRole('link', { name: 'Go to My LAND' })).toHaveAttribute('href', '/shop/my-items/lands')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(onDone).toHaveBeenCalled()
  })

  it("should say why it can't be rented, with Got it", () => {
    const onClose = vi.fn()
    render(<ShopRentDialog item={ITEM} step={{ kind: 'cant', reason: "Its owner hasn't let the Rentals contract take this LAND, so it can't be rented right now." }} onClose={onClose} />)
    const dialog = screen.getByRole('dialog', { name: 'This LAND can’t be rented' })
    expect(within(dialog).getByRole('alert')).toHaveTextContent("Its owner hasn't let the Rentals contract take this LAND")
    fireEvent.click(within(dialog).getByRole('button', { name: 'Got it' }))
    expect(onClose).toHaveBeenCalled()
  })
})

describe('when the rent dialog goes from one step to another', () => {
  it('should take the focus from the button that brought it, and leave it alone while the step stays', () => {
    const back = { onBack: () => {} }
    const review: ShopRentStep = { kind: 'review', details: DETAILS, canContinue: true, onContinue: () => {}, ...back }
    const confirm: ShopRentStep = { kind: 'confirm', details: DETAILS, typed: '', onTyped: () => {}, canContinue: false, onContinue: () => {}, ...back }
    const { rerender } = render(<ShopRentDialog item={ITEM} step={review} onClose={() => {}} />)
    screen.getByRole('button', { name: 'Continue' }).focus()
    rerender(<ShopRentDialog item={ITEM} step={confirm} onClose={() => {}} />)
    expect(screen.getByRole('group', { name: 'Confirm' })).toHaveFocus()
    const field = screen.getByLabelText('Enter 14 to confirm')
    field.focus()
    rerender(<ShopRentDialog item={ITEM} step={{ ...confirm, typed: '14', canContinue: true }} onClose={() => {}} />)
    expect(field).toHaveFocus()
    // Under way, the field and Continue are off.
    rerender(<ShopRentDialog item={ITEM} step={{ ...confirm, typed: '14', busy: 'Checking your MANA allowance…' }} onClose={() => {}} />)
    expect(screen.getByRole('group', { name: 'Confirm' })).toHaveFocus()
  })

  it('should take the focus to how the rent ended', () => {
    const rent: ShopRentStep = { kind: 'rent', details: DETAILS, days: 7, busy: 'Waiting for the network…', canRent: false, onRent: () => {}, onBack: () => {} }
    const { rerender } = render(<ShopRentDialog item={ITEM} step={rent} onClose={() => {}} />)
    rerender(<ShopRentDialog item={ITEM} step={{ kind: 'rented', until: 'Dec 31, 2026', myLand: { href: '/shop/my-assets' }, onDone: () => {} }} onClose={() => {}} />)
    expect(screen.getByRole('status')).toHaveFocus()
    rerender(<ShopRentDialog item={ITEM} step={{ kind: 'cant', reason: 'Its owner took it down.' }} onClose={() => {}} />)
    expect(screen.getByRole('alert')).toHaveFocus()
  })
})
