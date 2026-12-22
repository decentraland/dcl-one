import { check } from "@web-core/validate";

import { ThirdwebSessionSchema } from "../../persisted-schemas";

export const THIRDWEB_SESSION_KEY = "dcl:auth:thirdweb:v1";

export type ThirdwebSession = {
  token: string;
  address: string;
};

export function getThirdwebSession(): ThirdwebSession | null {
  if (typeof window === "undefined") return null;
  let parsed: unknown;
  try {
    const raw = window.localStorage.getItem(THIRDWEB_SESSION_KEY);
    if (!raw) return null;
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const session = check(ThirdwebSessionSchema, parsed, "persisted/thirdweb-session");
  if (!session?.token || !session?.address) return null;
  return session;
}

/**
 * Which thirdweb session this is: its token's length and a 53-bit hash of the token, so two sessions tell apart without
 * holding any of the token's characters. For comparing sessions and keying what a page holds for one, never as a
 * credential.
 */
export function thirdwebSessionFingerprint(session: Pick<ThirdwebSession, "token">): string {
  const { token } = session;
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${token.length}:${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

export function setThirdwebSession(session: ThirdwebSession | null): void {
  if (typeof window === "undefined") return;
  try {
    if (session) {
      window.localStorage.setItem(THIRDWEB_SESSION_KEY, JSON.stringify(session));
    } else {
      window.localStorage.removeItem(THIRDWEB_SESSION_KEY);
    }
  } catch {
  }
}

export function clearThirdwebSession(): void {
  setThirdwebSession(null);
}
