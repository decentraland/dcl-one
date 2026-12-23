import { sha256, stringToHex } from "viem";

import { DEFAULT_EXPIRATION_MS } from "./identity";

// What a native sign-in request is made of, shared by the app that starts it (native-shell.ts), the page that approves
// it (routes/auth.native.tsx) and the relay that hands the approval back (routes/internal.native-auth-relay.tsx).
// The scene CLI builds the same request in apps/dcl-scene-cli/src/start/deploy_rights.rs: a change here changes it
// there.

export const NATIVE_ID_RE = /^[0-9a-fA-F-]{30,80}$/;
export const NATIVE_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
/** A requester secret and its SHA-256 are both 32 bytes of lowercase hex. */
export const NATIVE_SECRET_RE = /^[0-9a-f]{64}$/;

/** The header the requester proves itself with when it reads the relay. */
export const NATIVE_SECRET_HEADER = "x-native-auth-secret";

/** A session key is delegated for no longer than a browser session's own, plus the clocks' disagreement. */
export const NATIVE_MAX_EXPIRATION_MS = DEFAULT_EXPIRATION_MS + 5 * 60_000;

export type NativeRequest = {
  id: string;
  ephemeral: string;
  /** As sent: the requester signs and compares this exact text. */
  expiration: string;
  /** SHA-256 of the secret only the requesting app holds. */
  reader: string;
};

function hashHex(text: string): string {
  return sha256(stringToHex(text)).slice(2);
}

/** What the relay keeps of the requester's secret. */
export function nativeReaderHash(secret: string): string {
  return hashHex(secret);
}

/**
 * The six digits the requesting app shows and the approval page asks for. They depend on every field of the request,
 * so a code matches one request only. Every input is in the link, so whoever made a link can compute its code: the
 * digits do not prove which app is asking. They make the person read a code off the app they started themselves, and
 * the approval page's own text asks for exactly that.
 */
export function nativeConfirmationCode(request: NativeRequest): string {
  const digest = hashHex(
    [
      "Decentraland native sign-in code",
      request.id,
      request.ephemeral.toLowerCase(),
      request.expiration,
      request.reader,
    ].join("\n"),
  );
  return String(Number.parseInt(digest.slice(0, 8), 16) % 1_000_000).padStart(6, "0");
}

/** The request a link or a relay body carries, or null when a field is missing, malformed or asks for too long. */
export function parseNativeRequest(
  fields: { id?: unknown; ephemeral?: unknown; expiration?: unknown; reader?: unknown },
  now = Date.now(),
): NativeRequest | null {
  const { id, ephemeral, expiration, reader } = fields;
  if (typeof id !== "string" || !NATIVE_ID_RE.test(id)) return null;
  if (typeof ephemeral !== "string" || !NATIVE_ADDR_RE.test(ephemeral)) return null;
  if (typeof reader !== "string" || !NATIVE_SECRET_RE.test(reader)) return null;
  if (typeof expiration !== "string") return null;
  const exp = Date.parse(expiration);
  if (!Number.isFinite(exp) || exp <= now || exp > now + NATIVE_MAX_EXPIRATION_MS) return null;
  return { id, ephemeral, expiration, reader };
}
