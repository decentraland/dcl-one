/**
 * Navigation, permission and response-header restrictions for the app's web contents.
 *
 * COOP + COEP (credentialless) go on the app's own documents only, so `self.crossOriginIsolated` holds for the Bevy
 * engine's SharedArrayBuffer. Frames the app embeds (wearable previews, video players) get COEP alone: Chromium
 * blocks a cross-origin frame whose response carries no COEP of its own.
 *
 * Electron keeps one onHeadersReceived listener per session, so the CDN CORS rewrite and the isolation headers share
 * one handler. Header names are case-insensitive: `setHeader` drops every casing first, since a spread of a
 * capitalized override appends a second header instead of replacing the first.
 */
import { URL } from 'node:url';
import { session, type Session } from 'electron';
import { app, shell } from 'electron';

const IS_DEV = import.meta.env.DEV;

type Permission = Parameters<
  Exclude<Parameters<Session['setPermissionRequestHandler']>[0], null>
>[1];

const ALLOWED_ORIGINS_AND_PERMISSIONS = new Map<string, Set<Permission>>(
  IS_DEV && import.meta.env.VITE_DEV_SERVER_URL
    ? [[new URL(import.meta.env.VITE_DEV_SERVER_URL).origin, new Set()]]
    : [],
);

/**
 * The session recorder's microphone: audio only, for the app's own top-level page, and only after Record is pressed.
 */
function isAppMicrophoneRequest(
  permission: Permission,
  details: Electron.PermissionRequest | Electron.MediaAccessPermissionRequest,
): boolean {
  if (permission !== 'media' || !details.isMainFrame) return false;
  const mediaTypes = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
  if (mediaTypes.length === 0 || mediaTypes.some(type => type !== 'audio')) return false;
  let url: URL;
  try {
    url = new URL(details.requestingUrl);
  } catch {
    return false;
  }
  if (IS_DEV && import.meta.env.VITE_DEV_SERVER_URL) {
    return url.origin === new URL(import.meta.env.VITE_DEV_SERVER_URL).origin;
  }
  return url.protocol === 'file:';
}

type AllowedOrigins<IsDev extends boolean> = IsDev extends true
  ? `http://${string}` | `https://${string}`
  : `https://${string}`;
const ALLOWED_EXTERNAL_ORIGINS = new Set<AllowedOrigins<typeof IS_DEV>>([
  'https://decentraland.org',
  'https://decentraland.today',
  'https://decentraland.zone',
  'https://dcl.dev',
  'https://studios.decentraland.org',
  'https://docs.decentraland.org',
  'https://youtube.com',
  'https://www.youtube.com',
  'https://github.com',
  ...(import.meta.env.VITE_ALLOWED_EXTERNAL_ORIGINS ?? '').split(',').filter(Boolean),
] as AllowedOrigins<typeof IS_DEV>[]);

app.on('ready', () => {
  const isolationFilter = { urls: ['file://*/*', 'http://localhost/*', 'http://localhost:*/*'] };

  const embedFilter = {
    urls: [
      'https://wearable-preview.decentraland.org/*',
      'https://wearable-preview.decentraland.today/*',
      'https://wearable-preview.decentraland.zone/*',
      'https://www.youtube.com/*',
      'https://youtube.com/*',
      'https://player.vimeo.com/*',
    ],
  };

  // The asset-packs CDN (Smart Item catalog, model files) intermittently serves cached responses without
  // Access-Control-Allow-Origin, which blocks the inspector's localhost fetches. Injected here; the content is public
  // and read-only, so `*` is safe.
  const contentFilter = {
    urls: [
      'https://builder-items.decentraland.org/*',
      'https://builder-items.decentraland.zone/*',
      'https://builder-items.decentraland.today/*',
    ],
  };

  const combinedFilter = {
    urls: [...isolationFilter.urls, ...embedFilter.urls, ...contentFilter.urls],
  };
  const matches = (url: string, patterns: string[]) =>
    patterns.some(pattern => {
      const re = new RegExp(
        '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
      );
      return re.test(url);
    });

  type ResponseHeaders = Record<string, string[]>;

  const hasHeader = (headers: ResponseHeaders, name: string) =>
    Object.keys(headers).some(key => key.toLowerCase() === name.toLowerCase());

  const setHeader = (headers: ResponseHeaders, name: string, value: string): ResponseHeaders => ({
    ...Object.fromEntries(
      Object.entries(headers).filter(([key]) => key.toLowerCase() !== name.toLowerCase()),
    ),
    [name]: [value],
  });

  session.defaultSession.webRequest.onHeadersReceived(combinedFilter, (details, callback) => {
    let responseHeaders: ResponseHeaders = details.responseHeaders ?? {};

    if (
      matches(details.url, contentFilter.urls) &&
      !hasHeader(responseHeaders, 'Access-Control-Allow-Origin')
    ) {
      responseHeaders = setHeader(responseHeaders, 'Access-Control-Allow-Origin', '*');
    }

    if (matches(details.url, isolationFilter.urls)) {
      responseHeaders = setHeader(responseHeaders, 'Cross-Origin-Opener-Policy', 'same-origin');
      responseHeaders = setHeader(
        responseHeaders,
        'Cross-Origin-Embedder-Policy',
        'credentialless',
      );
      responseHeaders = setHeader(responseHeaders, 'Cross-Origin-Resource-Policy', 'cross-origin');
    }

    if (matches(details.url, embedFilter.urls)) {
      responseHeaders = setHeader(
        responseHeaders,
        'Cross-Origin-Embedder-Policy',
        'credentialless',
      );
    }

    callback({ responseHeaders });
  });
});

app.on('web-contents-created', (_, contents) => {
  contents.on('will-navigate', (event, url) => {
    const { origin } = new URL(url);
    if (ALLOWED_ORIGINS_AND_PERMISSIONS.has(origin)) {
      return;
    }

    event.preventDefault();

    if (IS_DEV) {
      console.warn(`Blocked navigating to disallowed origin: ${origin}`);
    }
  });

  contents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const { origin } = new URL(webContents.getURL());

    const permissionGranted =
      !!ALLOWED_ORIGINS_AND_PERMISSIONS.get(origin)?.has(permission) ||
      isAppMicrophoneRequest(permission, details);
    callback(permissionGranted);

    if (!permissionGranted && IS_DEV) {
      console.warn(`${origin} requested permission for '${permission}', but was rejected.`);
    }
  });

  contents.setWindowOpenHandler(({ url }) => {
    const { origin } = new URL(url);
    if (ALLOWED_EXTERNAL_ORIGINS.has(origin as AllowedOrigins<typeof IS_DEV>)) {
      shell.openExternal(url).catch(console.error);
    } else if (IS_DEV) {
      console.warn(`Blocked the opening of a disallowed origin: ${origin}`);
    }

    return { action: 'deny' };
  });

  contents.on('will-attach-webview', (event, webPreferences, params) => {
    const { origin } = new URL(params.src);
    if (!ALLOWED_ORIGINS_AND_PERMISSIONS.has(origin)) {
      if (IS_DEV) {
        console.warn(`A webview tried to attach ${params.src}, but was blocked.`);
      }

      event.preventDefault();
      return;
    }

    delete webPreferences.preload;
    // @ts-expect-error `preloadURL` exists. - @see https://www.electronjs.org/docs/latest/api/web-contents#event-will-attach-webview
    delete webPreferences.preloadURL;

    webPreferences.nodeIntegration = false;

    webPreferences.contextIsolation = true;
  });
});
