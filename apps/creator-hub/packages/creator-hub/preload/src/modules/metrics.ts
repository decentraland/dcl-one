import type { MetricsRequest, MetricsResponse } from '/shared/types/metrics';

import { invoke } from '../services/ipc';

/**
 * Runs an analytics API request in the main process: Electron's `Origin: null` fails the service's CORS allow-list.
 * The renderer signs in and sends the headers; this fetches.
 */
export async function request<T>(req: MetricsRequest): Promise<MetricsResponse<T>> {
  return (await invoke('metrics.request', req)) as MetricsResponse<T>;
}
