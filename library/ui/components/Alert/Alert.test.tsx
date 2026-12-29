import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { GeneralCheck, GeneralInfoButton, GeneralWarningError } from '../../foundations/icons/general'
import { Alert } from './Alert'

describe('Alert', () => {
  describe('when it is a warning', () => {
    it('should be a status with its message, its tone and a decorative icon', () => {
      render(<Alert tone="warning">Insufficient Funds. You will need to buy 95 Credits to purchase this NAME.</Alert>)
      const alert = screen.getByRole('status')
      expect(alert).toHaveAttribute('data-tone', 'warning')
      expect(alert).toHaveTextContent('Insufficient Funds. You will need to buy 95 Credits to purchase this NAME.')
      expect(alert.firstElementChild).toHaveAttribute('aria-hidden', 'true')
      expect(alert.firstElementChild).toBeEmptyDOMElement()
    })
  })

  describe('when it is an error', () => {
    it('should interrupt as an alert', () => {
      render(<Alert tone="error">Something went wrong.</Alert>)
      expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong.')
    })
  })

  describe('when it is an error, an info or a success', () => {
    it.each([
      ['error', GeneralWarningError],
      ['info', GeneralInfoButton],
      ['success', GeneralCheck]
    ] as const)('should show the icon of its tone, hidden from assistive technology: %s', (tone, Icon) => {
      const { container } = render(<Alert tone={tone}>Your purchase</Alert>)
      const shown = container.querySelector('[data-tone] > svg')
      const own = render(<Icon />).container.querySelector('svg')
      expect(shown).toHaveAttribute('aria-hidden', 'true')
      expect(shown).toHaveAttribute('width', '20')
      expect(own?.innerHTML).toBeTruthy()
      expect(shown?.innerHTML).toBe(own?.innerHTML)
    })
  })

  describe('when a large success has no icon of its own', () => {
    it('should show the check in a circle, unlike the small one', () => {
      const { container } = render(
        <>
          <Alert tone="success">Saved.</Alert>
          <Alert tone="success" size="lg">
            Your purchase was successful!
          </Alert>
        </>
      )
      const [small, large] = [...container.querySelectorAll('svg')]
      expect(large?.innerHTML).not.toBe(small?.innerHTML)
    })
  })

  describe('when it ends a purchase', () => {
    it('should take the large size and the icon it is given, hidden from assistive technology', () => {
      render(
        <Alert tone="success" size="lg" icon={<img src="/check.svg" alt="" data-testid="check" />}>
          Your purchase was successful!
        </Alert>
      )
      const alert = screen.getByRole('status')
      expect(alert).toHaveAttribute('data-size', 'lg')
      expect(alert.querySelector('svg')).toBeNull()
      expect(screen.getByTestId('check').parentElement).toHaveAttribute('aria-hidden', 'true')
    })
  })

  describe('when it has a title and an action', () => {
    it('should put the title above the message and end the message with the action', () => {
      render(
        <Alert tone="warning" title="Heads up" action={<a href="/shop/credits">Learn more</a>}>
          You need more Credits.
        </Alert>
      )
      const title = screen.getByText('Heads up')
      const link = screen.getByRole('link', { name: 'Learn more' })
      expect(title.nextElementSibling).toBe(link.parentElement)
      expect(link.parentElement).toHaveTextContent('You need more Credits. Learn more')
    })
  })

  describe('when it has a control', () => {
    it('should put the control at its end, after the message rather than inside it', () => {
      render(
        <Alert tone="warning" control={<button type="button">Buy ETH</button>}>
          You need more ETH for the new fee.
        </Alert>
      )
      const alert = screen.getByRole('status')
      const button = screen.getByRole('button', { name: 'Buy ETH' })
      expect(alert).toHaveAttribute('data-control')
      expect(alert.lastElementChild).toContainElement(button)
      expect(screen.getByText('You need more ETH for the new fee.')).not.toContainElement(button)
    })

    it('should mark nothing without one', () => {
      render(<Alert tone="warning">You need more ETH for the new fee.</Alert>)
      expect(screen.getByRole('status')).not.toHaveAttribute('data-control')
    })
  })

  describe('when it has buttons', () => {
    it('should put them after the message, in their order and inside the alert', () => {
      render(
        <Alert
          tone="warning"
          title="Sign-in changed"
          actions={
            <>
              <button type="button">Back to cart</button>
              <button type="button">Try again</button>
            </>
          }
        >
          Go back to your cart to check it.
        </Alert>
      )
      const alert = screen.getByRole('status')
      const message = screen.getByText('Go back to your cart to check it.')
      const buttons = screen.getAllByRole('button')
      expect(buttons.map((button) => button.textContent)).toEqual(['Back to cart', 'Try again'])
      for (const button of buttons) {
        expect(alert).toContainElement(button)
        expect(message).not.toContainElement(button)
        expect(message.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      }
      expect(alert).toHaveAttribute('data-actions')
      expect(alert).not.toHaveAttribute('data-control')
      expect(alert.querySelector('[aria-hidden="true"]')?.nextElementSibling).toContainElement(message)
    })

    it('should take either its buttons or a control, never both', () => {
      // @ts-expect-error -- the two are separate places for a button
      render(<Alert control={<button type="button">Buy ETH</button>} actions={<button type="button">Try again</button>}>Text</Alert>)
      expect(screen.getByText('Text')).toBeInTheDocument()
    })
  })

  describe('when its role is given apart from its tone', () => {
    it('should interrupt as an alert in the warning colour', () => {
      render(
        <Alert tone="warning" role="alert">
          The price changed. Buy at the new price.
        </Alert>
      )
      const alert = screen.getByRole('alert')
      expect(alert).toHaveAttribute('data-tone', 'warning')
      expect(screen.queryByRole('status')).toBeNull()
    })

    it('should wait its turn as a status in the error colour', () => {
      render(
        <Alert tone="error" role="status">
          Nothing was bought.
        </Alert>
      )
      expect(screen.getByRole('status')).toHaveAttribute('data-tone', 'error')
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('should be no live region as a note', () => {
      render(<Alert role="note">Up to 10 MANA will leave your account.</Alert>)
      expect(screen.getByRole('note')).toHaveTextContent('Up to 10 MANA will leave your account.')
      expect(screen.queryByRole('status')).toBeNull()
    })
  })

  describe('when no tone is given', () => {
    it('should be an info status', () => {
      render(<Alert>Saved.</Alert>)
      expect(screen.getByRole('status')).toHaveAttribute('data-tone', 'info')
    })
  })
})
