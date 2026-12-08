export const AUTH_DEEPLINK_SIGNIN_CHANNEL = 'auth:deep-link-signin';

/**
 * Payload of a deep-link sign in, forwarded from main to the renderer.
 *
 * `authRequestId` ties the returned identity to the sign in this app started, so the renderer must
 * match it before applying the identity. Null when the link carries no correlation id.
 */
export type DeepLinkSignIn = {
  identityId: string;
  authRequestId: string | null;
};
