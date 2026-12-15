import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { ConfirmationDialog, PopupHost, closeTopPopup, resetPopups, showConfirm, showConfirmation, type ConfirmationDialogProps } from '../design'

afterEach(resetPopups)

const base: ConfirmationDialogProps = { text: 'Sure?', cancelLabel: 'NO', confirmLabel: 'YES', onCancel: vi.fn(), onConfirm: vi.fn() }
const card = (props: Partial<ConfirmationDialogProps> = {}): HTMLElement => {
  render(<ConfirmationDialog {...base} {...props} />)
  return screen.getByRole('dialog', { name: props.text ?? 'Sure?' })
}
const pictures = (el: HTMLElement): string[] => [...el.querySelectorAll('img')].map((img) => img.getAttribute('src') ?? '')

describe('ConfirmationDialog', () => {
  it('is the confirmation card, named by its question, with Cancel before the answer and no ×', () => {
    const el = card()
    expect(el).toHaveAttribute('data-look', 'confirmation')
    expect(within(el).getByRole('heading', { name: 'Sure?' })).toBeInTheDocument()
    expect(within(el).getAllByRole('button').map((b) => b.textContent)).toEqual(['NO', 'YES'])
    expect(within(el).getByRole('button', { name: 'NO' })).toHaveAttribute('data-variant', 'dialogCancel')
    expect(within(el).getByRole('button', { name: 'YES' })).toHaveAttribute('data-variant', 'dialogConfirm')
    expect(pictures(el)).toEqual([])
  })

  it('answers through its two handlers', () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    const el = card({ onCancel, onConfirm })
    fireEvent.click(within(el).getByRole('button', { name: 'NO' }))
    fireEvent.click(within(el).getByRole('button', { name: 'YES' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('draws a picture bare, and rims and badges it only when asked', () => {
    const bare = card({ image: 'https://cdn/a.png' })
    expect(pictures(bare)).toEqual(['https://cdn/a.png'])
    expect(bare.querySelector('[data-rim]')).toBeNull()
    expect(bare.querySelector('img')).toHaveAttribute('data-fit', 'cover')
    const full = card({ text: 'Leave?', image: 'https://cdn/b.png', imageRim: true, quitBadge: true, imageFit: 'contain' })
    expect(full.querySelector('[data-rim]')).not.toBeNull()
    expect(pictures(full)).toHaveLength(2)
    expect(pictures(full)[1]).toMatch(/leave-badge/)
    expect(full.querySelector('img')).toHaveAttribute('data-fit', 'contain')
  })

  it('draws no badge without a picture', () => {
    expect(pictures(card({ quitBadge: true, imageRim: true }))).toEqual([])
  })

  it('draws who it is about in place of the picture, which becomes the mark on them', () => {
    const el = card({ image: 'https://cdn/ban.png', imageRim: true, quitBadge: true, user: { name: 'Pablo', picture: 'https://cdn/pablo.png', color: '#ffd140' } })
    expect(pictures(el)).toEqual(['https://cdn/pablo.png', 'https://cdn/ban.png'])
    expect(el.querySelector('[data-rim]')).toBeNull()
  })

  it('draws the giver before the one acted on', () => {
    const el = card({ image: 'https://cdn/transfer.png', fromUser: { name: 'Eve', picture: 'https://cdn/eve.png' }, user: { name: 'Pablo', picture: 'https://cdn/pablo.png' } })
    expect(pictures(el)).toEqual(['https://cdn/eve.png', 'https://cdn/pablo.png', 'https://cdn/transfer.png'])
  })

  it('draws no giver without someone acted on', () => {
    expect(pictures(card({ fromUser: { name: 'Eve', picture: 'https://cdn/eve.png' } }))).toEqual([])
  })

  it('draws the line under the question unless it is blank, and lets it size the card only when asked', () => {
    expect(card({ subText: '   ' }).textContent).toBe('Sure?NOYES')
    const fixed = card({ text: 'Fixed', subText: 'A line' })
    expect(within(fixed).getByText('A line')).not.toHaveAttribute('data-grows')
    const grows = card({ text: 'Grows', subText: <b>A longer line</b>, subTextGrows: true })
    expect(within(grows).getByText('A longer line').parentElement).toHaveAttribute('data-grows')
  })

  it('draws a link after the buttons', () => {
    const onClick = vi.fn()
    const el = card({ link: { label: 'Contact Support', onClick } })
    expect(within(el).getAllByRole('button').map((b) => b.textContent)).toEqual(['NO', 'YES', 'Contact Support'])
    fireEvent.click(within(el).getByRole('button', { name: 'Contact Support' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe('showConfirmation', () => {
  const ask = (): Promise<boolean> => {
    let answer!: Promise<boolean>
    act(() => {
      answer = showConfirmation({ text: 'Delete this?', cancelLabel: 'CANCEL', confirmLabel: 'DELETE', image: 'https://cdn/delete.png' })
    })
    return answer
  }

  it('is true from the answer', async () => {
    render(<PopupHost />)
    const answer = ask()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete this?' })).getByRole('button', { name: 'DELETE' }))
    expect(await answer).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('is false from Cancel, from a press on the scrim and from the session Cancel', async () => {
    render(<PopupHost />)
    let answer = ask()
    fireEvent.click(screen.getByRole('button', { name: 'CANCEL' }))
    expect(await answer).toBe(false)
    answer = ask()
    fireEvent.click(screen.getByRole('dialog').parentElement!.parentElement!)
    expect(await answer).toBe(false)
    answer = ask()
    act(() => closeTopPopup())
    expect(await answer).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('showConfirm', () => {
  it('asks in the same card, with no picture, its body under the question and sizing the card', () => {
    render(<PopupHost />)
    act(() => {
      void showConfirm({ title: 'Sign out?', body: 'You return to the start screen.' })
    })
    const el = screen.getByRole('dialog', { name: 'Sign out?' })
    expect(el).toHaveAttribute('data-look', 'confirmation')
    expect(pictures(el)).toEqual([])
    expect(within(el).getByText('You return to the start screen.')).toHaveAttribute('data-grows')
    expect(within(el).getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel', 'Confirm'])
  })
})
