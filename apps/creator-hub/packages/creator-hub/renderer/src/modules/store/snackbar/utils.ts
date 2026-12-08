import type {
  CustomNotificationType,
  CustomNotification,
  GenericNotification,
  NotificationId,
  Severity,
  Opts,
} from './types';

let incrementalId = 0;

function getId(type: string): NotificationId {
  return `${type}_${++incrementalId}`;
}

export function createCustomNotification(
  notification: CustomNotificationType,
  opts?: Opts,
): CustomNotification {
  return { ...notification, ...opts, id: opts?.requestId || getId(notification.type) };
}

export function sanitizePreviewError(raw: string | undefined): string {
  const fallback = 'A build error stopped the preview. Check your scene code.';
  if (!raw) return fallback;
  const esbuildDiagnostic = /([^\s:]+):(\d+):(\d+):\s*(?:ERROR|error):\s*([^\n]+)/gi;
  const found: string[] = [];
  for (const match of raw.matchAll(esbuildDiagnostic)) {
    const file = match[1].replace(/^.*?(?=(?:src|assets)[/\\])/i, '');
    found.push(`${file}:${match[2]}:${match[3]} — ${match[4].trim()}`);
    if (found.length >= 5) break;
  }
  return found.length > 0 ? found.join('\n') : fallback;
}

export function createGenericNotification(
  severity: Severity,
  message: string,
  opts?: Opts & { description?: string },
): GenericNotification {
  const { description, ...rest } = opts || {};
  return {
    ...rest,
    id: rest?.requestId || getId('generic'),
    type: 'generic',
    severity,
    message,
    description,
  };
}
