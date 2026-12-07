import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SpecialNotification } from './SpecialNotification'

describe('SpecialNotification', () => {
  describe('when the producer passes an open action', () => {
    it('should name the button with the open label and call the action once per click', async () => {
      const onOpen = vi.fn()
      render(<SpecialNotification title="A friend sent you a gift!" openLabel="Open the gift" onOpen={onOpen} />)
      await userEvent.click(screen.getByRole('button', { name: 'Open the gift' }))
      expect(onOpen).toHaveBeenCalledOnce()
    })
  })

  describe('when the producer passes no open action', () => {
    it('should render the message without a button', () => {
      render(<SpecialNotification title="Badge unlocked" description="Explorer level 2" />)
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      expect(screen.getByText('Badge unlocked')).toBeInTheDocument()
      expect(screen.getByText('Explorer level 2')).toBeInTheDocument()
    })
  })

  describe('when the artwork is still loading', () => {
    it('should keep it decorative and start its entrance only once it has loaded', () => {
      const { container } = render(<SpecialNotification title="Gift" image="/gift.png" />)
      const image = container.querySelector('img') as HTMLImageElement
      expect(image).toHaveAttribute('alt', '')
      expect(image).not.toHaveAttribute('data-loaded')
      fireEvent.load(image)
      expect(image).toHaveAttribute('data-loaded')
    })
  })
})
