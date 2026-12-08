/**
 * Transport types for the analytics (creators-data) API. Requests run in the main process: Electron's renderer sends
 * `Origin: null`, which no CORS allow-list matches. Signing stays in the renderer; only the ADR-44 headers cross IPC.
 */
export type MetricsRequest = {
  baseUrl: string;
  path: string;
  headers?: Record<string, string>;
  method?: 'GET' | 'POST' | 'PUT';
  body?: unknown;
  rawBody?: string;
};

export type MetricsResponse<T = unknown> =
  | { ok: true; status: number; data: T }
  /**
   * Failures come back as values rather than thrown errors: an unauthorized or
   * not-yet-deployed endpoint is an expected state the UI renders, not a crash.
   */
  | {
      ok: false;
      status: number;
      error: string;
      body?: unknown;
      retryAfterSeconds?: number;
    };
