// A page for test/browser/notificationToast.browser.test.ts: the HUD's new-notification toast, laid out in a real browser.
import { createRoot } from 'react-dom/client'
import { NotificationToastHost, queueNotificationToasts } from '@hud/features/notifications/NotificationToast'

document.documentElement.style.setProperty('--ui-scale', '1')
// Measured where the page settles.
document.head.append(Object.assign(document.createElement('style'), { textContent: '*,*::before,*::after{animation:none!important;transition:none!important}' }))

createRoot(document.getElementById('root')!).render(
  <NotificationToastHost
    notifications={{ list: [], unread: 0, open: true, toggle: () => {}, close: () => {}, markAllRead: () => {} }}
  />
)
// The test queues the toast it measures, `window.toast(title, description)`.
Object.assign(window, {
  toast(title: string, description: string) {
    queueNotificationToasts([{ id: title, type: 'credits_on_demand_granted', timestamp: String(Date.now()), read: false, metadata: { title, description } }])
  }
})
