import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Slot } from '../design/Slot'

const glyph = <svg data-testid="glyph" />

describe('Slot', () => {
  describe('when it is empty', () => {
    it('is one button named by its category, with no picture and no unequip button', () => {
      render(<Slot label="Hat" icon={glyph} onUnequip={vi.fn()} />)
      expect(screen.getAllByRole('button')).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'Hat' })).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('button', { name: 'Hat' }).closest('[data-state]')).toHaveAttribute('data-state', 'empty')
    })
  })

  describe('when it holds an item', () => {
    it('draws the picture and calls back on a press', () => {
      const onSelect = vi.fn()
      const { container } = render(<Slot label="Hat" icon={glyph} thumbnail="hat.png" rarity="epic" selected onSelect={onSelect} />)
      expect(container.querySelector('img')).toHaveAttribute('src', 'hat.png')
      expect(container.querySelector('[data-rarity]')).toHaveAttribute('data-rarity', 'epic')
      fireEvent.click(screen.getByRole('button', { name: 'Hat' }))
      expect(onSelect).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: 'Hat' })).toHaveAttribute('aria-pressed', 'true')
    })

    it('puts its unequip button beside the slot, not in it', () => {
      const onSelect = vi.fn()
      const onUnequip = vi.fn()
      render(<Slot label="Hat" icon={glyph} thumbnail="hat.png" onSelect={onSelect} onUnequip={onUnequip} />)
      const unequip = screen.getByRole('button', { name: 'Unequip Hat' })
      expect(screen.getByRole('button', { name: 'Hat' })).not.toContainElement(unequip)
      fireEvent.click(unequip)
      expect(onUnequip).toHaveBeenCalledOnce()
      expect(onSelect).not.toHaveBeenCalled()
    })

    it('draws the tile it is given behind the picture', () => {
      const { container } = render(<Slot label="Hat" icon={glyph} thumbnail="hat.png" tile="tile.webp" />)
      expect((container.querySelector('[data-rarity]') as HTMLElement).style.getPropertyValue('--slot-tile')).toContain('tile.webp')
    })
  })

  describe('when its item is hidden', () => {
    it('offers a toggle that shows it, then hides it again', () => {
      const onToggle = vi.fn()
      const { rerender } = render(<Slot label="Hair" icon={glyph} thumbnail="hair.png" hidden onToggleHidden={onToggle} />)
      const toggle = screen.getByRole('button', { name: 'Show Hair' })
      expect(toggle).toHaveAttribute('aria-pressed', 'false')
      fireEvent.click(toggle)
      expect(onToggle).toHaveBeenCalledOnce()
      rerender(<Slot label="Hair" icon={glyph} thumbnail="hair.png" hidden forced onToggleHidden={onToggle} />)
      expect(screen.getByRole('button', { name: 'Hide Hair' })).toHaveAttribute('aria-pressed', 'true')
    })
  })

  describe('when it cannot be used', () => {
    it('cannot be pressed while loading or blocked', () => {
      const { rerender } = render(<Slot label="Hat" icon={glyph} loading />)
      expect(screen.getByRole('button', { name: 'Hat' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Hat' })).toHaveAttribute('aria-busy', 'true')
      rerender(<Slot label="Hat" icon={glyph} blocked lockIcon={<svg data-testid="lock" />} />)
      expect(screen.getByRole('button', { name: 'Hat' })).toBeDisabled()
      expect(screen.getByTestId('lock')).toBeInTheDocument()
    })
  })

  it('takes its texts from labels', () => {
    render(<Slot label="Hat" icon={glyph} thumbnail="hat.png" onUnequip={vi.fn()} labels={{ unequip: 'Quitar' }} />)
    expect(screen.getByRole('button', { name: 'Quitar' })).toBeInTheDocument()
  })
})
