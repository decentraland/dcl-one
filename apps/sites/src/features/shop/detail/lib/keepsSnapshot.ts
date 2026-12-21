import { pickRenderer } from "./pickRenderer";

type Connection = { saveData?: boolean; effectiveType?: string };

/** The connections that keep the snapshot (Network Information API `effectiveType`). */
const SLOW_CONNECTIONS = new Set(["slow-2g", "2g", "3g"]);

/**
 * Whether this visit keeps a host's still picture instead of booting a Bevy preview: no WebGL, Data Saver on, or a slow
 * connection. Browsers without `navigator.connection` (Safari, Firefox) are judged by WebGL alone.
 */
export function keepsSnapshot(): boolean {
  if (pickRenderer().reason === "no-webgl") return true;
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  if (connection?.saveData === true) return true;
  return connection?.effectiveType !== undefined && SLOW_CONNECTIONS.has(connection.effectiveType);
}
