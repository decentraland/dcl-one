import { localStorageGetIdentity } from '@dcl/single-sign-on-client';

import { buildMetricsUrl } from '/shared/urls';
import { chunk } from '/shared/utils';

import { metrics } from '#preload';
import { config } from '/@/config';

import { AuthServerProvider } from './auth';
import { signedHeaders } from './signedFetch';

const METRICS_API_URL = config.get('METRICS_API_URL');

/** The service answers a 400 above this many locations. */
export const MAX_LOCATIONS_PER_REQUEST = 100;

const PATH = '/metrics';

export type MetricLocation = {
  world?: string;
  x: number;
  y: number;
};

export type MetricRow = {
  series: string | null;
  /** Week-start Monday (`2026-06-15`) for the `*_weekly` metrics; `null` for `_30d`/`_60d`. */
  period: string | null;
  value: number;
};

export type LocationMetrics = MetricLocation & {
  location_key: string;
  builder_project_id: string | null;
  metrics: Record<string, MetricRow[]>;
};

export type MetricsBatch = {
  exported_at: string;
  source: string;
  locations: LocationMetrics[];
};

/**
 * ADR-44 signed-fetch headers for a request main will make. The signed payload is
 * `<method>:<pathname>:<timestamp>:<metadata>`, with method and pathname in lower case; the body is
 * not signed.
 *
 * The account and identity are read before the first `await`, so a caller that checks the signed-in
 * account right before the call gets that account's signature.
 *
 * @param metadata - signed and sent as `x-identity-metadata`, e.g. a body's `hashPayload`.
 * @throws when no account is connected or it has no stored identity.
 */
export async function buildSignedHeaders(
  baseUrl: string,
  path: string,
  method: 'get' | 'post' | 'put' = 'post',
  metadata: Record<string, string> = {},
): Promise<Record<string, string>> {
  const address = AuthServerProvider.getAccount();
  if (!address) throw new Error('No connected account found');

  const identity = localStorageGetIdentity(address);
  if (!identity) throw new Error('No identity found');

  const { pathname } = buildMetricsUrl(baseUrl, path);
  const headers = await signedHeaders(identity, method, pathname, metadata);
  return Object.fromEntries(headers.entries());
}

/**
 * Pairs each answered entry with the location asked for. Identity comes from what we sent; the
 * response's `location_key` is for the service's logs and is ambiguous when a location repeats.
 */
function readPositionally(
  requested: MetricLocation[],
  answered: LocationMetrics[],
): LocationMetrics[] {
  if (answered.length !== requested.length) {
    throw new Error(
      `The analytics API answered ${answered.length} of ${requested.length} locations, so the response cannot be read positionally`,
    );
  }
  return requested.map((location, index) => {
    const { location_key, builder_project_id, metrics: bag } = answered[index];
    return { ...location, location_key, builder_project_id, metrics: bag };
  });
}

/**
 * Every metric the service holds for the given locations, in one batched call
 * per 100 locations.
 *
 * Requests run in the main process: Electron's renderer sends `Origin: null`,
 * which the service's CORS allow-list rejects, so a renderer-side fetch never
 * sees the response.
 */
export async function fetchMetrics(locations: MetricLocation[]): Promise<MetricsBatch> {
  const batches = await Promise.all(
    chunk(locations, MAX_LOCATIONS_PER_REQUEST).map(async group => {
      const response = await metrics.request<MetricsBatch>({
        baseUrl: METRICS_API_URL,
        path: PATH,
        headers: await buildSignedHeaders(METRICS_API_URL, PATH),
        body: { locations: group },
      });
      if (!response.ok) throw new Error(response.error);
      return { ...response.data, locations: readPositionally(group, response.data.locations) };
    }),
  );

  const [first] = batches;
  return {
    exported_at: first.exported_at,
    source: first.source,
    locations: batches.flatMap(batch => batch.locations),
  };
}
