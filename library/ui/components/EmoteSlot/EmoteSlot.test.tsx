import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { EmoteSlot } from './EmoteSlot'

describe('EmoteSlot', () => {
  describe('when it is empty', () => {
    it('is one button named by its number and None, with no unequip button', () => {
      render(<EmoteSlot number={3} onUnequip={vi.fn()} />)
      expect(screen.getAllByRole('button')).toHaveLength(1)
      expect(screen.getByRole('button', { name: '3 None' })).toHaveAttribute('aria-pressed', 'false')
    })
  })

  describe('when it holds an emote', () => {
    it('is named by its number and the emote, and calls back on a press', () => {
      const onSelect = vi.fn()
      render(<EmoteSlot number={1} name="Wave" thumbnail="wave.png" rarity="epic" selected onSelect={onSelect} />)
      fireEvent.click(screen.getByRole('button', { name: '1 Wave' }))
      expect(onSelect).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: '1 Wave' })).toHaveAttribute('aria-pressed', 'true')
    })

    it('puts its unequip button right after the slot, not in it', () => {
      const onUnequip = vi.fn()
      render(<EmoteSlot number={4} name="Clap" thumbnail="clap.png" onUnequip={onUnequip} unequipSound="unequip" />)
      const buttons = screen.getAllByRole('button')
      expect(buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['4 Clap', 'Unequip Clap'])
      expect(buttons[0]).not.toContainElement(buttons[1]!)
      fireEvent.click(screen.getByRole('button', { name: 'Unequip Clap' }))
      expect(onUnequip).toHaveBeenCalledOnce()
      expect(buttons[1]).toHaveAttribute('data-ui-sound', 'unequip')
    })

    it("draws the host's picture element and its tile", () => {
      const { container } = render(<EmoteSlot number={2} name="Dance" thumbnail={<img data-testid="pic" alt="" />} rarity="rare" tile="rare-tile.webp" />)
      expect(screen.getByTestId('pic')).toBeInTheDocument()
      expect((container.querySelector('[data-rarity]') as HTMLElement).style.getPropertyValue('--emote-slot-tile')).toContain('rare-tile.webp')
    })
  })
})
