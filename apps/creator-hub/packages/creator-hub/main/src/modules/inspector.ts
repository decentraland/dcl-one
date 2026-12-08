import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { app, type WebContents } from 'electron';
import log from 'electron-log';

import type { Child } from './bin';
import * as cache from './cache';
import { getAvailablePort } from './port';
import {
  getRealmServerBacklog,
  subscribeRealmServerLogs,
  usesRealmServer,
} from './realm-server-logs';
import { createStaticHandler } from './static-server';

type DebuggerState = {
  preview: Child;
  listener: number;
  unsubscribeRealmServer?: () => void;
  exitHandler: () => void;
  targets: Set<WebContents>;
};

const debuggers: Map<string, DebuggerState> = new Map();

function sendToTargets(state: DebuggerState, eventName: string, data: string) {
  for (const wc of state.targets) {
    if (!wc.isDestroyed()) wc.send(eventName, data);
  }
}

// Loopback only: the app's windows are the only clients, and they use `http://localhost`.
const INSPECTOR_HOST = '127.0.0.1';

let inspectorServer: Server | null = null;

export function killInspectorServer() {
  if (!inspectorServer) {
    return;
  }

  try {
    inspectorServer.close(err => {
      if (err) {
        log.error('Error closing inspector server:', err);
      } else {
        log.info('Inspector server closed successfully');
      }
    });

    inspectorServer = null;
  } catch (error) {
    log.error('Error killing inspector server:', error);
  }
}

export async function start() {
  if (inspectorServer) {
    killInspectorServer();
  }

  const port = await getAvailablePort();
  let inspectorPath = '';

  if (import.meta.env.DEV) {
    inspectorPath = resolve(app.getAppPath(), '..', '..', 'packages', 'inspector', 'public');
  } else {
    inspectorPath = resolve(app.getAppPath(), 'node_modules', '@dcl', 'inspector', 'public');
  }

  const origin = `localhost:${port}`;

  // Cross-origin isolation headers: the Bevy engine needs SharedArrayBuffer, which needs a cross-origin-isolated context.
  // They mirror the inspector's dev proxy (build.js) and the engine's service worker. COEP is `credentialless`, not
  // `require-corp`, so engine subresource loads are not blocked. Harmless for the Babylon renderer.
  const headers = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  };
  const serveStatic = createStaticHandler({ root: inspectorPath, headers });
  const serveAbout = serveBevyAgentAbout(inspectorPath, origin, headers);

  const server = createServer((req, res) => {
    serveAbout(req, res)
      .then(served => (served ? undefined : serveStatic(req, res)))
      .catch(error => {
        log.error('Inspector server request failed:', error);
        res.destroy();
      });
  });
  server.on('error', error => {
    log.error('Inspector server error:', error);
  });
  server.listen(port, INSPECTOR_HOST, () => {
    log.info(`Inspector running at http://localhost:${port}`);
  });
  inspectorServer = server;

  return port;
}

// The Bevy editor-agent scene is a static realm at public/bevy-agent. Its manifest (`bevy-agent/about`) bakes a
// `__ORIGIN__` placeholder into baseUrl, since the port is known only at launch. Rewrite that one file on the fly; every
// other file is content-addressed. The realm is served at `/bevy-agent/bevy-agent/about`.
const AGENT_ABOUT_PATH = '/bevy-agent/bevy-agent/about';

function serveBevyAgentAbout(
  inspectorPath: string,
  origin: string,
  headers: Record<string, string>,
) {
  const aboutFile = resolve(inspectorPath, 'bevy-agent', 'bevy-agent', 'about');
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = (req.url || '').split('?')[0];
    if ((req.method !== 'GET' && req.method !== 'HEAD') || url !== AGENT_ABOUT_PATH) {
      return false;
    }
    let contents: string;
    try {
      contents = await readFile(aboutFile, 'utf8');
    } catch {
      return false;
    }
    const body = Buffer.from(contents.replaceAll('__ORIGIN__', origin));
    res.writeHead(200, {
      ...headers,
      'Content-Type': 'application/json',
      'Content-Length': body.byteLength,
    });
    res.end(body);
    return true;
  };
}

function getDebuggerChannel(path: string) {
  return `debugger://${path}`;
}

function teardownDebugger(state: DebuggerState) {
  state.unsubscribeRealmServer?.();
  state.preview.off(state.listener);
  state.preview.process.off('exit', state.exitHandler);
}

export async function attachSceneDebugger(
  sender: WebContents,
  path: string,
): Promise<{ eventName: string; backlog: string[] }> {
  const preview = cache.getPreview(path);

  if (!preview || !preview.child.alive()) {
    throw new Error(`Preview not found for path: ${path}`);
  }

  const eventName = getDebuggerChannel(path);
  const { child } = preview;

  const stale = debuggers.get(path);
  if (stale && stale.preview !== child) {
    teardownDebugger(stale);
    debuggers.delete(path);
  }

  let state = debuggers.get(path);
  if (!state) {
    const created: DebuggerState = {
      preview: child,
      listener: 0,
      exitHandler: () => {},
      targets: new Set<WebContents>(),
    };
    created.listener = child.on(
      /(.*)/i,
      (data?: string) => {
        if (data) sendToTargets(created, eventName, data);
      },
      { sanitize: false },
    );
    created.exitHandler = () => {
      sendToTargets(created, eventName, '\n--- Process exited ---\n');
      teardownDebugger(created);
      debuggers.delete(path);
    };
    child.process.once('exit', created.exitHandler);
    // The preview's own output never shows the shared server's logs, so they are forwarded
    // from the editor realm, whichever realm process is serving the scene at the time.
    if (usesRealmServer(child)) {
      created.unsubscribeRealmServer = subscribeRealmServerLogs(path, text =>
        sendToTargets(created, eventName, text),
      );
    }
    debuggers.set(path, created);
    state = created;
  }

  state.targets.add(sender);
  sender.once('destroyed', () => detachSceneDebugger(sender, path));

  // Return the logs so far with the invoke, not pushed on the channel: a push races the renderer's listener, which
  // subscribes only once this invoke resolves, so a re-attach would drop the backlog. The shared server's logs go first.
  const serverBacklog = state.unsubscribeRealmServer ? getRealmServerBacklog(path) : '';
  const backlog = [...(serverBacklog ? [serverBacklog] : []), ...child.stdall({ sanitize: false })];

  return { eventName, backlog };
}

export function detachSceneDebugger(sender: WebContents, path: string): void {
  const existing = debuggers.get(path);
  if (!existing) return;
  existing.targets.delete(sender);
  if (existing.targets.size === 0) {
    teardownDebugger(existing);
    debuggers.delete(path);
  }
}
