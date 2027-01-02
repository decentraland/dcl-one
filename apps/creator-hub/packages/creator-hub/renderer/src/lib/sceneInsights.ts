import { localStorageGetIdentity } from '@dcl/single-sign-on-client';
import type { AuthLinkType } from '@dcl/schemas';

import { config } from '/@/config';

import { AuthServerProvider } from './auth';
import { type AuthChain, type AuthIdentity, createIdentityKeys, signWithKeys } from './identity';
import { coordsToId } from './land';
import type { Place } from './places';
import { signedHeaders } from './signedFetch';
import { SceneToolError } from './sceneTools';

/**
 * Server logs of a deployed scene's Multiplayer Server, from scene insights.
 *
 * Scene insights accepts only an `insights` scoped login of at most 12 hours. The Creator Hub
 * makes one per session: new keys, delegated by the signed-in session's key with the three read
 * grants and nothing else, so a leaked scoped key reads logs and nothing more. The delegation is
 * only as good as the session that signs it, so the scoped login ends when that session does if
 * it ends sooner than 11 hours from now, and none is made in a session's last minutes.
 */
const INSIGHTS_URL = () => config.get('SCENE_INSIGHTS_URL');

/** Whether this network names a scene insights service. */
export const hasInsights = () => Boolean(INSIGHTS_URL());

const SERVICE = 'insights';
const GRANTS = ['logs-read', 'executions-read', 'metrics-read'] as const;
/** Kept under the service's 12-hour limit, so a clock running slightly ahead still passes. */
const SESSION_MS = 11 * 60 * 60 * 1000;
/** A session this close to its end is replaced before the next request. */
const RENEW_MARGIN_MS = 5 * 60 * 1000;

const SCOPED_EPHEMERAL = 'ECDSA_SCOPED_EPHEMERAL' as AuthLinkType;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogEntry = {
  id: string;
  timestamp: string;
  level: LogLevel;
  source: 'scene' | 'engine' | 'stderr' | 'unknown';
  executionId?: string | null;
  entityId?: string | null;
  message: string;
  truncated: boolean;
};

export type LogPage = { logs: LogEntry[]; nextCursor: string | null; retentionStart?: string };

export type LogQuery = {
  level?: LogLevel;
  q?: string;
  cursor?: string;
  limit?: number;
  /** The earliest line, as ISO-8601; the server reads the last hour when it is left out. */
  from?: string;
};

/** The text the session key signs to hand the new keys the read grants until `expiration`. */
export function scopedLoginMessage(ephemeralAddress: string, expiration: Date): string {
  return [
    'Decentraland Scoped Login',
    `Ephemeral: ${ephemeralAddress.toLowerCase()}`,
    `Expiration: ${expiration.toISOString()}`,
    ...GRANTS.map(operation => `Allow: ${SERVICE}:${operation}`),
  ].join('\n');
}

const SIGN_IN_AGAIN = 'Sign in again to read server logs.';

const sessionEnd = (session: Pick<AuthIdentity, 'expiration'>) =>
  new Date(session.expiration).getTime();

/**
 * A scoped identity under `session`: its chain plus one scoped link signed by the session key,
 * ending 11 hours from `now` or when `session` ends, whichever is sooner.
 */
export async function createScopedIdentity(
  session: Pick<AuthIdentity, 'ephemeralIdentity' | 'authChain' | 'expiration'>,
  now = Date.now(),
): Promise<AuthIdentity> {
  const end = Math.min(now + SESSION_MS, sessionEnd(session));
  if (!(end - now > RENEW_MARGIN_MS)) throw new SceneToolError(401, SIGN_IN_AGAIN);
  const ephemeralIdentity = createIdentityKeys();
  const expiration = new Date(end);
  const payload = scopedLoginMessage(ephemeralIdentity.address, expiration);
  const signature = await signWithKeys(session.ephemeralIdentity, payload);
  const authChain: AuthChain = [
    ...session.authChain,
    { type: SCOPED_EPHEMERAL, payload, signature },
  ];
  return { ephemeralIdentity, expiration, authChain };
}

let scoped: { address: string; sessionKey: string; identity: AuthIdentity } | null = null;

async function scopedIdentity(): Promise<AuthIdentity> {
  const address = AuthServerProvider.getAccount()?.toLowerCase();
  const session = address ? (localStorageGetIdentity(address) as AuthIdentity | null) : null;
  if (!address || !session) throw new SceneToolError(401, SIGN_IN_AGAIN);
  const sessionKey = session.ephemeralIdentity.address.toLowerCase();
  if (
    scoped?.address === address &&
    scoped.sessionKey === sessionKey &&
    scoped.identity.expiration.getTime() - Date.now() > RENEW_MARGIN_MS
  ) {
    return scoped.identity;
  }
  const identity = await createScopedIdentity(session);
  scoped = { address, sessionKey, identity };
  return identity;
}

/** Forgets the scoped login, so the next request makes a new one. */
export function resetInsightsSession() {
  scoped = null;
}

/** `/v1/realms/{realm}/scenes/{parcel}`: the world's name, or `main` for Genesis City. */
export function scenePath(place: Pick<Place, 'world' | 'base'>): string {
  const realm = place.world ?? 'main';
  return `/v1/realms/${encodeURIComponent(realm)}/scenes/${encodeURIComponent(
    coordsToId(place.base.x, place.base.y),
  )}`;
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

async function signedInsightsRequest(path: string, accept: string, signal?: AbortSignal) {
  const base = INSIGHTS_URL();
  if (!base) throw new SceneToolError(-1, 'This network has no server logs service.');
  const url = new URL(`${base}${path}`);
  const headers = await signedHeaders(await scopedIdentity(), 'GET', url.pathname, {}, { accept });
  let response: Response;
  try {
    response = await fetch(url.toString(), { headers, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new SceneToolError(0, error instanceof Error ? error.message : String(error));
  }
  if (response.status === 401) resetInsightsSession();
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let reason = text || `HTTP ${response.status}`;
    try {
      reason = JSON.parse(text)?.error || JSON.parse(text)?.message || reason;
    } catch {
      // A plain-text reason is used as it is.
    }
    throw new SceneToolError(response.status, reason);
  }
  return response;
}

/** One page of the scene's logs, newest first. */
export async function fetchLogs(
  place: Pick<Place, 'world' | 'base'>,
  { level, q, cursor, limit = 100, from }: LogQuery = {},
  signal?: AbortSignal,
): Promise<LogPage> {
  const response = await signedInsightsRequest(
    `${scenePath(place)}/logs${query({ level, q, cursor, limit, from })}`,
    'application/json',
    signal,
  );
  const body = await response.json();
  return {
    logs: Array.isArray(body?.logs) ? body.logs : [],
    nextCursor: body?.nextCursor ?? null,
    retentionStart: body?.retentionStart,
  };
}

/** The largest page the logs route answers. */
const COUNT_PAGE = 1000;
/** Error lines counted at most; past it the count reads "10,000+". */
export const MAX_COUNTED_ERRORS = 10_000;

/**
 * The error lines the scene wrote since `since`, counted page by page on the server's error
 * filter. `capped` when there are more than `MAX_COUNTED_ERRORS`.
 */
export async function countErrorsSince(
  place: Pick<Place, 'world' | 'base'>,
  since: Date,
  signal?: AbortSignal,
  read: typeof fetchLogs = fetchLogs,
): Promise<{ count: number; capped: boolean }> {
  const from = since.toISOString();
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await read(place, { level: 'error', from, cursor, limit: COUNT_PAGE }, signal);
    count += page.logs.filter(line => line.level === 'error').length;
    cursor = page.nextCursor ?? undefined;
  } while (cursor && count < MAX_COUNTED_ERRORS);
  const capped = count > MAX_COUNTED_ERRORS || (count === MAX_COUNTED_ERRORS && !!cursor);
  return { count: Math.min(count, MAX_COUNTED_ERRORS), capped };
}

/**
 * Reads server-sent events from `stream`, calling `onEvent` with each event's name and data. It
 * resolves when the stream ends.
 */
export async function readEvents(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void,
) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    await readBlocks();
  } catch (error) {
    // `onEvent` threw (the server reported an error): stop reading the stream.
    await reader.cancel().catch(() => {});
    throw error;
  }

  async function readBlocks() {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '');
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length) onEvent(event, data.join('\n'));
      }
    }
  }
}

/** The message of the tail's `error` event, `{"error": "..."}`. */
export function tailErrorReason(data: string) {
  try {
    const reason = JSON.parse(data)?.error;
    if (typeof reason === 'string' && reason) return reason;
  } catch {
    // Not JSON: the text itself is the reason.
  }
  return data;
}

/**
 * Follows the scene's new log lines until `signal` aborts. Resolves when the server ends the
 * stream; rejects with the server's reason when it refuses.
 */
export async function tailLogs(
  place: Pick<Place, 'world' | 'base'>,
  filters: Pick<LogQuery, 'level' | 'q'>,
  onLog: (entry: LogEntry) => void,
  signal: AbortSignal,
) {
  const response = await signedInsightsRequest(
    `${scenePath(place)}/logs${query(filters)}`,
    'text/event-stream',
    signal,
  );
  if (!response.body) return;
  await readEvents(response.body, (event, data) => {
    if (event === 'error') throw new Error(tailErrorReason(data));
    if (event !== 'log') return;
    try {
      onLog(JSON.parse(data));
    } catch {
      // A line that is not JSON is not a log entry.
    }
  });
}
