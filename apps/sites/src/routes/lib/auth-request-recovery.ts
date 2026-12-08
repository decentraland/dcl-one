import {
  rejectionOutcome,
  unverifiableReason,
  validateAuthRequest,
  type AllowedMethod,
  type RequestRejection,
  type UnverifiableReason,
  namedSender,
  isRecord,
} from "./auth-request-params";
import { ContractLookupUnavailable, RefusedDecentralandCall, type TransactionRoute } from "./auth-request-route";

export type RelayView = { state: "in_flight" } | { state: "sent"; txHash: string } | { state: "unknown" };

export type RecoverResponse = {
  expiration: string;
  code: number;
  method: string;
  params?: unknown[];
  sender?: string;
  challenge?: string;
  relay?: RelayView;
};

export type ReadyRequest = Omit<RecoverResponse, "method" | "params"> & {
  method: AllowedMethod;
  params: unknown[];
};

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * The node's `relay`, when there is one. One this page can't read still counts as a relayed call, reading as unknown,
 * so nothing is offered to sign again.
 */
export function parseRelayView(value: unknown): RelayView | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) return { state: "unknown" };
  const { state, txHash } = value;
  if (state === "in_flight") return { state };
  if (state === "sent" && typeof txHash === "string" && TX_HASH_RE.test(txHash)) return { state, txHash };
  return { state: "unknown" };
}

export function parseRecoverResponse(value: unknown): RecoverResponse | null {
  if (!isRecord(value)) return null;
  const { expiration, code, method, params, sender, challenge } = value;
  if (typeof expiration !== "string" || typeof code !== "number") return null;
  if (typeof method !== "string") return null;
  if (params !== undefined && !Array.isArray(params)) return null;
  if (sender !== undefined && typeof sender !== "string") return null;
  if (challenge !== undefined && typeof challenge !== "string") return null;
  const relay = parseRelayView(value.relay);
  return { expiration, code, method, params, sender, challenge, ...(relay ? { relay } : {}) };
}

export function isRequestExpired(expiration: string, now: number = Date.now()): boolean {
  const expiresAt = Date.parse(expiration);
  return Number.isFinite(expiresAt) && expiresAt <= now;
}

export type LoadResult =
  | { kind: "ok"; request: RecoverResponse }
  | { kind: "not_found" }
  | { kind: "expired" }
  | { kind: "fulfilled"; relay?: RelayView }
  | { kind: "error"; message: string };

type RecoveryOutcome =
  | {
      kind: "ready";
      request: ReadyRequest;
      needsValidation: boolean;
      unverifiable: UnverifiableReason;
      route: TransactionRoute | null;
    }
  | { kind: "lookup_unavailable" }
  | { kind: "not_found" }
  | { kind: "expired" }
  | { kind: "fulfilled" }
  | { kind: "error"; message: string }
  | { kind: "rejected"; rejection: RequestRejection; reported: boolean }
  | { kind: "relayed"; relay: RelayView; sender: string };

export type OutcomeError = { code: number; message: string };

export type RecoveryDeps = {
  load: (id: string) => Promise<LoadResult>;
  requiresValidation: (id: string) => Promise<boolean>;
  connectedAddress: () => Promise<string | null>;
  postOutcome: (id: string, body: { sender: string; error: OutcomeError }) => Promise<{ ok: boolean }>;
  route: (params: unknown[]) => Promise<TransactionRoute>;
  checkSignature?: (method: AllowedMethod, params: unknown[]) => void;
  now?: () => number;
};

export async function recoverAuthRequest(
  id: string,
  deps: RecoveryDeps,
): Promise<RecoveryOutcome> {
  const [result, needsValidation] = await Promise.all([
    deps.load(id),
    deps.requiresValidation(id),
  ]);
  if (result.kind === "fulfilled" && result.relay) return { kind: "relayed", relay: result.relay, sender: "" };
  if (result.kind === "fulfilled") return { kind: "fulfilled" };
  if (result.kind !== "ok") return result;

  const req = result.request;
  // Another device's or an earlier call from this account went to the node's relay: signing now could only be refused or
  // be a second call. Its outcome is shown instead, even if the request has expired.
  if (req.relay) return { kind: "relayed", relay: req.relay, sender: namedSender(req.sender) ?? "" };
  if (isRequestExpired(req.expiration, (deps.now ?? Date.now)())) {
    return { kind: "expired" };
  }

  const reject =async (rejection: RequestRejection): Promise<RecoveryOutcome> => {
    const sender = (await deps.connectedAddress().catch(() => null)) ?? namedSender(req.sender) ?? "";
    const reported = sender
      ? await deps
          .postOutcome(id, { sender, error: rejectionOutcome(rejection) })
          .then((res) => res.ok, () => false)
      : false;
    return { kind: "rejected", rejection, reported };
  };

  const validated = validateAuthRequest(req.method, req.params, req.sender ?? null);
  if (!validated.ok) return reject(validated.rejection);

  const { method, params } = validated.request;
  if (method === "eth_signTypedData_v3" || method === "eth_signTypedData_v4") {
    try {
      deps.checkSignature?.(method, params);
    } catch (err) {
      if (err instanceof RefusedDecentralandCall) return reject(err.rejection);
      return { kind: "error", message: (err as Error)?.message ?? "This request couldn't be checked." };
    }
  }
  let route: TransactionRoute | null = null;
  if (method === "eth_sendTransaction") {
    try {
      route = await deps.route(params);
    } catch (err) {
      if (err instanceof RefusedDecentralandCall) return reject(err.rejection);
      if (err instanceof ContractLookupUnavailable) return { kind: "lookup_unavailable" };
      return { kind: "error", message: (err as Error)?.message ?? "This request couldn't be checked." };
    }
  }
  return {
    kind: "ready",
    request: { ...req, method, params },
    needsValidation,
    unverifiable: unverifiableReason(method, params),
    route,
  };
}
