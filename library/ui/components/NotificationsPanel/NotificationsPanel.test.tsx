import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { NotificationsPanel } from './NotificationsPanel'

describe('NotificationsPanel', () => {
  describe('when a host renders its rows and actions', () => {
    beforeEach(() => {
      render(
        <NotificationsPanel
          product="web"
          title="Notifications"
          titleId="inbox-title"
          actions={<button type="button">Close</button>}
        >
          <ul>
            <li>Friend Request Received!</li>
          </ul>
        </NotificationsPanel>
      )
    })

    it('should give the title the id the host labels its dialog with', () => {
      expect(screen.getByRole('heading', { level: 2, name: 'Notifications' })).toHaveAttribute(
        'id',
        'inbox-title'
      )
    })

    it('should scroll the rows in a focusable region named by the title, with the header outside it', () => {
      const region = screen.getByRole('region', { name: 'Notifications' })
      expect(region).toHaveAttribute('tabindex', '0')
      expect(within(region).getByText('Friend Request Received!')).toBeInTheDocument()
      expect(region).not.toContainElement(screen.getByRole('heading', { name: 'Notifications' }))
      expect(region).not.toContainElement(screen.getByRole('button', { name: 'Close' }))
    })
  })
})
