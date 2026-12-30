import type { UpdateNotice } from '/shared/types/analytics';

import { analytics } from '#preload';

import type { Notification } from '/@/modules/store/snackbar/types';

/** The update a notification offers, or null when it offers none. */
export function getUpdateNotice(notification: Notification): UpdateNotice | null {
  switch (notification.type) {
    case 'new-dependency-version':
      return 'dependencies';
    case 'bevy-unsupported-sdk':
      return 'unsupported_sdk';
    case 'sdk-skills':
      return notification.installed ? 'skills' : 'missing_skills';
    case 'outdated-smart-items':
      return 'smart_items';
    default:
      return null;
  }
}

export function trackUpdateNotice(
  notice: UpdateNotice,
  action: 'update' | 'dismiss',
  projectId: string | undefined,
): void {
  void analytics.track('Scene Update Notice', { notice, action, project_id: projectId ?? null });
}
