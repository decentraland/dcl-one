/**
 * No page may frame /auth/requests: it hands this browser's signing key to an app and approves wallet requests, so a
 * framing page could lay its own buttons over Continue or Approve (clickjacking). Every frame is refused, stricter than
 * /play's same-origin rule (play-framing.ts).
 */
export const NO_FRAMES = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
} as const;

export function isFramed(win: { top: unknown; self: unknown } = window): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}
