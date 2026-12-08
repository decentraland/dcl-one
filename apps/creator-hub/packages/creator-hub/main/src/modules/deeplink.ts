import { app } from 'electron';
import log from 'electron-log';

import { AUTH_DEEPLINK_SIGNIN_CHANNEL, type DeepLinkSignIn } from '/shared/deeplink';
import { restoreOrCreateMainWindow } from '/@/mainWindow';

export const DEEPLINK_PROTOCOL = 'dcl-creator-hub';
const DEEPLINK_PREFIX = `${DEEPLINK_PROTOCOL}://`;

export type Deeplink = {
  action: string;
  params: URLSearchParams;
};

let pendingDeeplink: string | null = null;

/**
 * Whether this build should claim the deeplink scheme with the OS. A macOS dev build must not: its executable is bare
 * Electron, so it would register the generic com.github.electron bundle that every Electron project shares, and
 * outrank the installed Creator Hub. Windows and Linux register the full command line, so dev registration is safe there.
 */
export function shouldRegisterProtocolClient(isDevBuild: boolean, osPlatform: string): boolean {
  return !(isDevBuild && osPlatform === 'darwin');
}

export function isDeeplink(arg: string): boolean {
  return typeof arg === 'string' && arg.startsWith(DEEPLINK_PREFIX);
}

export function parseDeeplink(url: string): Deeplink | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${DEEPLINK_PROTOCOL}:`) {
      log.warn(`[Deeplink] Ignoring URL with unexpected protocol: ${url}`);
      return null;
    }
    return { action: parsed.hostname, params: parsed.searchParams };
  } catch (error) {
    log.warn(`[Deeplink] Failed to parse URL: ${url}`, error);
    return null;
  }
}

async function dispatchSignIn(payload: DeepLinkSignIn): Promise<void> {
  const window = await restoreOrCreateMainWindow();
  if (!window.isDestroyed()) {
    window.webContents.send(AUTH_DEEPLINK_SIGNIN_CHANNEL, payload);
  }
}

export async function handleDeeplink(url: string): Promise<void> {
  const deeplink = parseDeeplink(url);
  if (!deeplink) return;

  if (!app.isReady()) {
    pendingDeeplink = url;
    return;
  }

  log.info(
    `[Deeplink] Handling deeplink: action="${deeplink.action}" params-keys="${Array.from(deeplink.params.keys()).join(',')}"`,
  );

  const signin = deeplink.params.get('signin');
  if (deeplink.action === 'open' && signin) {
    await dispatchSignIn({
      identityId: signin,
      authRequestId: deeplink.params.get('authRequestId'),
    });
    return;
  }

  await restoreOrCreateMainWindow();
}

export async function flushPendingDeeplink(): Promise<void> {
  if (!pendingDeeplink) return;
  const url = pendingDeeplink;
  pendingDeeplink = null;
  await handleDeeplink(url);
}
