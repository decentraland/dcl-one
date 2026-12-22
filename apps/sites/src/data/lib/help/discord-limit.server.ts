import { isIP } from "node:net";
import { pairingDatabaseUrl, pairingPool } from "../catalyst/pool.server";
import { clientIp, rateKey } from "../client-ip.server";
import { withDeadline } from "../request-deadline";

// Use the same full-at representation and outage policy as shared::fleet_limit.
const spend = `
  WITH clock AS (SELECT timezone('UTC', clock_timestamp()) AS at)
  INSERT INTO ops.rate_limit_buckets AS b (scope, key, full_at)
  SELECT $1, $2, at + $3 * interval '1 millisecond' FROM clock
  ON CONFLICT (scope, key) DO UPDATE
    SET full_at = greatest(b.full_at, (SELECT at FROM clock)) + $3 * interval '1 millisecond'
    WHERE b.full_at <= (SELECT at FROM clock) + $4 * interval '1 millisecond'
`;

function bucket(scope: string, capacity: number, refillMs: number) {
  const fullAt = new Map<string, number>();
  const maxDebt = (capacity - 1) * refillMs;
  let sweepAt = 0;
  return async (key: string) => {
    const now = Date.now();
    if (now >= sweepAt) {
      for (const [id, until] of fullAt) if (until <= now) fullAt.delete(id);
      sweepAt = now + 60_000;
    }
    const until = fullAt.get(key);
    if (until === undefined && fullAt.size >= 10_000) return false;
    if (until !== undefined && until > now + maxDebt) return false;
    fullAt.set(key, Math.max(now, until ?? now) + refillMs);
    if (!pairingDatabaseUrl()) return true;
    try {
      const result = await withDeadline(
        () => pairingPool().query(spend, [scope, key, refillMs, maxDebt]), 250,
      );
      return result.rowCount === 1;
    } catch {
      console.warn("[discord] Shared limit unavailable, using local budget", scope);
      return true;
    }
  };
}

const verify = bucket("sites-discord-verify", 5, 120_000);
const invite = bucket("sites-discord-invite", 10, 12_000);

export function allowVerification(request: Request) {
  const ip = clientIp(request);
  return verify(isIP(ip) ? rateKey(ip) : "local");
}

export const allowInvite = () => invite("all");
