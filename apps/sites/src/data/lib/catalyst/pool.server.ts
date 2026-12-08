import { Pool } from "pg";

/**
 * Pairing sessions live in `CATALYST_DATABASE_URL` only: the legacy places string may name a read-only database, where every pairing write would fail.
 */
export function pairingDatabaseUrl(): string | undefined {
  if (typeof process === "undefined") return undefined;
  return process.env.CATALYST_DATABASE_URL || undefined;
}

function newPool(name: string, connectionString: string | undefined, max: number, statementTimeoutMs: number): Pool {
  const created = new Pool({
    connectionString,
    max,
    statement_timeout: statementTimeoutMs,
    idle_in_transaction_session_timeout: 30_000,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  // An idle client's error is emitted on the pool; unhandled, it would end the process.
  created.on("error", (err) => {
    console.error(`[${name}] idle database connection failed: ${err.message}`);
  });
  return created;
}

let pairPool: Pool | null = null;

export function pairingPool(): Pool {
  pairPool ??= newPool("pair-db", pairingDatabaseUrl(), 4, 5_000);
  return pairPool;
}
