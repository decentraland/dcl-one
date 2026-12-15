import { describe, it, expect, afterEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import type { AppNotification } from '@explorer-core/engine/protocol'
import { PopupHost, resetPopups } from '../../design'
import { clearGiftPopups } from '../../features/gifting/GiftReceivedPopup'
import { NotificationToastHost, clearNotificationToasts } from '../../features/notifications/NotificationToast'
import { clearRewardPopups } from '../../features/rewards/RewardPopup'
import { renderSession, enterAsGuest } from '../harness'

// The toast and the popup are tested in ./giftReceived.test.tsx; these drive the session that shows them.
const SENDER = '0x1234567890abcdef1234567890abcdef12345678'

const gift = (id: string): AppNotification => ({
  id,
  type: 'transfer_received',
  timestamp: String(Date.now()),
  read: false,
  metadata: { senderAddress: SENDER, receiverAddress: '0x' + '9'.repeat(40) }
})

const close = (): void => act(() => screen.getByRole('button', { name: 'CLOSE' }).click())

afterEach(() => {
  act(() => {
    clearGiftPopups()
    clearRewardPopups()
    clearNotificationToasts()
    resetPopups()
  })
})

describe('a gift in the session', () => {
  const toast = (): HTMLElement => screen.getByRole('button', { name: /Gift received/ })

  it('a polled gift shows its toast and opens no popup; the first load shows neither', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    render(<NotificationToastHost notifications={h.session().notifications} />)
    act(() => h.driver.emit({ kind: 'notifications', notifications: [gift('old')] }))
    expect(screen.queryByRole('button', { name: /Gift received/ })).toBeNull()
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [gift('new')] }))
    expect(toast().textContent).toContain('sent you something!')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('the toast opens the popup', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    render(<NotificationToastHost notifications={h.session().notifications} />)
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [gift('a')] }))
    act(() => toast().click())
    expect(screen.getByRole('dialog').textContent).toContain('ON ITS WAY TO YOUR BACKPACK')
    close()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('gifts that arrive together show one toast after another and open no popup', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    render(<NotificationToastHost notifications={h.session().notifications} />)
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [gift('b'), gift('a')] }))
    expect(screen.getAllByRole('button', { name: /Gift received/ })).toHaveLength(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a backlog toasts its gift and reward and opens no popup', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    render(<NotificationToastHost notifications={h.session().notifications} />)
    const reward: AppNotification = { id: 'r', type: 'reward_in_progress', timestamp: String(Date.now()), read: false, metadata: { tokenName: 'Hat' } }
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [gift('old')], backlog: true }))
    expect(toast()).toBeTruthy()
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [reward], backlog: true }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a reward and a gift from one poll open the reward popup alone; the gift popup opens after it, from the toast', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    render(<NotificationToastHost notifications={h.session().notifications} />)
    const reward: AppNotification = { id: 'r', type: 'reward_in_progress', timestamp: String(Date.now()), read: false, metadata: { tokenName: 'Hat' } }
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [gift('a'), reward] }))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: 'New Item Unlocked!' })).toBeTruthy()
    act(() => screen.getByRole('button', { name: 'COLLECT' }).click())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('logout closes the gift popup the player opened', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    render(<NotificationToastHost notifications={h.session().notifications} />)
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [gift('a')] }))
    act(() => toast().click())
    expect(screen.getByRole('dialog')).toBeTruthy()
    await act(async () => h.session().logout())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('a gift already in the list shows nothing when polled again', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    render(<PopupHost />)
    render(<NotificationToastHost notifications={h.session().notifications} />)
    act(() => h.driver.emit({ kind: 'notifications', notifications: [gift('a')] }))
    act(() => h.driver.emit({ kind: 'notificationsNew', notifications: [gift('a')] }))
    expect(screen.queryByRole('button', { name: /Gift received/ })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
