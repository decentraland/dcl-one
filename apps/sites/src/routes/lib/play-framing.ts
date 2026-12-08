/**
 * Who may frame the web Explorer's documents, /play (the shell) and /play/app.html (the HUD and engine): only this origin.
 * The shell keeps the sign-in key and draws BUY ITEM, SEND GIFT and SEND TIP, so a framing page of another site could lay
 * its own buttons over them (clickjacking). The shell checks the same in the page (apps/bevy-explorer/src/play/shell/framing.ts).
 */
export const SAME_ORIGIN_FRAMES = {
  "Content-Security-Policy": "frame-ancestors 'self'",
  "X-Frame-Options": "SAMEORIGIN",
} as const;
