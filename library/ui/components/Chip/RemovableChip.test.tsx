import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RemovableChip } from './Chip'

describe('RemovableChip', () => {
  describe('when the label is a string', () => {
    it('should keep its full text available when the display truncates it', () => {
      render(<RemovableChip label="state.score" removeLabel="Unbind score" onRemove={vi.fn()} />)

      expect(screen.getByText('state.score')).toHaveAttribute('title', 'state.score')
      expect(screen.getByRole('button', { name: 'Unbind score' })).toBeInTheDocument()
    })
  })

  describe('when the label is an element', () => {
    it('should preserve the label and expose only the removal button', () => {
      const onRemove = vi.fn();
      render(<RemovableChip label={<span>Score</span>} removeLabel="Unbind score" onRemove={onRemove} />)

      expect(screen.getByText('Score').parentElement).not.toHaveAttribute('title')
      const button = screen.getByRole('button', { name: 'Unbind score' })
      expect(button).toBe(screen.getByRole('button'))
      fireEvent.click(button)
      expect(onRemove).toHaveBeenCalledTimes(1)
    })
  })
})
