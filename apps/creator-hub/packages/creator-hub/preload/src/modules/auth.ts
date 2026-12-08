import { ipcRenderer, type IpcRendererEvent } from 'electron';
import { AUTH_DEEPLINK_SIGNIN_CHANNEL, type DeepLinkSignIn } from '/shared/deeplink';

/**
 * Subscribes to deep-link sign-in events pushed from main while the app runs. Returns the cleanup that removes the listener.
 */
export function onDeepLinkSignIn(cb: (payload: DeepLinkSignIn) => void) {
  const handler = (_event: IpcRendererEvent, payload: DeepLinkSignIn) => cb(payload);
  ipcRenderer.on(AUTH_DEEPLINK_SIGNIN_CHANNEL, handler);
  return {
    cleanup: () => {
      ipcRenderer.off(AUTH_DEEPLINK_SIGNIN_CHANNEL, handler);
    },
  };
}
