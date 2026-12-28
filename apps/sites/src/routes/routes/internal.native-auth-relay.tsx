import { createHash, timingSafeEqual } from "node:crypto";

import { clientIp } from "@/data/lib/client-ip.server";
import { buildEphemeralMessage } from "@/data/lib/auth/identity";
import {
  NATIVE_ADDR_RE,
  NATIVE_ID_RE,
  NATIVE_SECRET_HEADER,
  NATIVE_SECRET_RE,
  parseNativeRequest,
} from "@/data/lib/auth/native-request";
import { allowPairCreate } from "@/data/lib/auth/pair-store.server";

// The requesting app polls every few seconds, so an approval nobody collects within a minute is dropped.
const TTL_MS = 60_000;
const MAX_ENTRIES = 500;

type Entry = {
  signer: string;
  signature: string;
  ephemeral: string;
  expiration: string;
  /** SHA-256 of the secret the requesting app reads with. */
  reader: string;
  at: number;
};

const store = new Map<string, Entry>();

function sweep(): void {
  const now = Date.now();
  for (const [key, entry] of store) {
    if (now - entry.at > TTL_MS) store.delete(key);
  }
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

const SIG_RE = /^0x[0-9a-fA-F]{130,260}$/;

function bad(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function holdsSecret(secret: string, reader: string): boolean {
  const presented = createHash("sha256").update(secret).digest();
  const stored = Buffer.from(reader, "hex");
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

export async function action({ request }: { request: Request }) {
  if (request.method !== "POST") return bad(405, "POST only");
  sweep();
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return bad(400, "invalid JSON");
  }
  const { id, signer, signature, ephemeral, expiration, reader } = body;
  if (typeof id !== "string" || !NATIVE_ID_RE.test(id)) return bad(400, "bad id");
  if (typeof signer !== "string" || !NATIVE_ADDR_RE.test(signer)) {
    return bad(400, "bad signer");
  }
  if (typeof ephemeral !== "string" || !NATIVE_ADDR_RE.test(ephemeral)) {
    return bad(400, "bad ephemeral");
  }
  if (typeof signature !== "string" || !SIG_RE.test(signature)) {
    return bad(400, "bad signature");
  }
  if (typeof reader !== "string" || !NATIVE_SECRET_RE.test(reader)) {
    return bad(400, "bad reader");
  }
  const native = parseNativeRequest({ id, ephemeral, expiration, reader });
  if (!native) return bad(400, "bad expiration");
  if (!allowPairCreate(clientIp(request))) return bad(429, "too many sign-ins, try again later");

  // Only a delegation the signer really made is kept: the same text the approval page signs.
  let recovered: string;
  try {
    const { recoverMessageAddress } = await import("viem");
    recovered = await recoverMessageAddress({
      message: buildEphemeralMessage(ephemeral.toLowerCase(), new Date(native.expiration)),
      signature: signature as `0x${string}`,
    });
  } catch {
    return bad(400, "unrecoverable signature");
  }
  if (recovered.toLowerCase() !== signer.toLowerCase()) {
    return bad(400, "signature does not match signer");
  }

  // An answer waiting for one requester is never replaced by one addressed to another.
  const waiting = store.get(id);
  if (waiting && waiting.reader !== reader) return bad(409, "already answered");
  store.set(id, { signer, signature, ephemeral, expiration: native.expiration, reader, at: Date.now() });
  return new Response(null, {
    status: 204,
    headers: { "cache-control": "no-store" },
  });
}

export async function loader({ request }: { request: Request }) {
  sweep();
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!NATIVE_ID_RE.test(id)) return bad(400, "bad id");
  // Asked before the id is looked up, so a reader without a secret learns nothing about the request.
  const secret = request.headers.get(NATIVE_SECRET_HEADER) ?? "";
  if (!NATIVE_SECRET_RE.test(secret)) return bad(403, "requester secret required");
  const entry = store.get(id);
  if (!entry) {
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  }
  if (!holdsSecret(secret, entry.reader)) return bad(403, "not this request's requester");
  store.delete(id);
  const { at: _at, reader: _reader, ...payload } = entry;
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
