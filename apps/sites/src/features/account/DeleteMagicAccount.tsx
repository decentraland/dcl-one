import { useMutation } from "@tanstack/react-query";

import { magicApiKey } from "@/data/lib/auth/magic-config";
import { magicAccountState, magicClient } from "@/data/lib/auth/magic-session";
import { getIdentity } from "@/data/lib/auth/session";
import { signRequest } from "@/data/lib/auth/signer";

import { reportDeleteAccountRequest } from "./accountEvents";
import { ACCOUNT_COPY } from "./copy";

const copy = ACCOUNT_COPY.magicDeletion;

/** A failed deletion; `support` marks the ones the member should take to support. */
export class DeletionError extends Error {
  constructor(message: string, readonly support = false) {
    super(message);
  }
}

/** The relay's 403s share a status, so its `code` field tells them apart. */
const FORBIDDEN = new Map<unknown, string>([
  ["origin_not_allowed", copy.originRefused],
  ["token_too_old", copy.forbidden],
  ["token_reused", copy.reused],
  ["wallet_mismatch", copy.walletMismatch],
]);

function deletionError(status: number, code: unknown): DeletionError {
  switch (status) {
    case 401: return new DeletionError(copy.signInAgain);
    case 403: return new DeletionError(FORBIDDEN.get(code) ?? copy.signInAgain);
    case 429: return new DeletionError(copy.rateLimited, true);
    case 502:
    case 504: return new DeletionError(copy.unknown);
    case 503: return new DeletionError(copy.unavailable, true);
    default: return new DeletionError(copy.failed);
  }
}

async function errorCode(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
}

/**
 * Deletes the Magic account of `address`: a fresh Magic token, signed by the session that is on that
 * address, sent to the auth relay. Refuses before any request when the session or Magic is on another account.
 */
export function useMagicAccountDeletion({ address, onDeleted }: { address: string; onDeleted: () => void }) {
  return useMutation({
    mutationFn: async () => {
      const report = reportDeleteAccountRequest();
      try {
        await deleteMagicAccount(address);
      } catch (error) {
        void report.failed(error);
        throw error;
      }
      void report.succeeded();
    },
    onSuccess: onDeleted,
  });
}

async function deleteMagicAccount(address: string): Promise<void> {
  const identity = getIdentity();
  if (!identity || identity.signer.toLowerCase() !== address.toLowerCase()) {
    throw new Error(copy.signInAgain);
  }
  const magic = await magicClient(magicApiKey());
  // Its token authorizes the deletion: asked only while Magic is plainly logged in as this account (`magicAccountState`).
  // Logged in as another, it would be that account's token, which the relay refuses as a mismatch, so it is said here.
  const state = await magicAccountState(magic, address);
  if (state === "another") throw new Error(copy.walletMismatch);
  if (state !== "current") throw new Error(copy.magicSignIn);
  const didToken = await magic.user.getIdToken({ lifespan: 120 });
  const url = "/auth-api/accounts";
  const { headers } = await signRequest(identity, "DELETE", url, { didToken });
  const response = await fetch(url, { method: "DELETE", headers }).catch(() => {
    throw new DeletionError(copy.unknown);
  });
  if (!response.ok) throw deletionError(response.status, await errorCode(response));
  await response.body?.cancel().catch(() => {});
}
