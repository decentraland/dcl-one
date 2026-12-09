import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ButtonIcon } from './ButtonIcon'

describe('when ButtonIcon renders an icon', () => {
  it('should be a button named by its label, with the icon hidden from assistive technology', () => {
    render(<ButtonIcon icon={<svg data-testid="glyph" />} label="Edit picture" size="sm" />)
    const button = screen.getByRole('button', { name: 'Edit picture' })
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveAttribute('data-size', 'sm')
    expect(button).toHaveAttribute('data-shape', 'squaredDark')
    expect(screen.getByTestId('glyph').parentElement).toHaveAttribute('aria-hidden', 'true')
  })

  it('should default to the 40px size', () => {
    render(<ButtonIcon icon={<svg />} label="Menu" tooltip={false} />)
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveAttribute('data-size', 'md')
  })

  it('should run its click and refuse one while disabled', async () => {
    const onClick = vi.fn()
    const { rerender } = render(<ButtonIcon icon={<svg />} label="Edit" onClick={onClick} tooltip={false} />)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    rerender(<ButtonIcon icon={<svg />} label="Edit" onClick={onClick} tooltip={false} disabled />)
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('should show its label in a tooltip on hover', async () => {
    render(<ButtonIcon icon={<svg />} label="Replace picture" />)
    await userEvent.hover(screen.getByRole('button', { name: 'Replace picture' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Replace picture')
  })
})
