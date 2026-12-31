// A signed fetch (ADR-44) from a wallet key held in Node: the headers decentraland-crypto-fetch sends,
// so the journey can call the stack's signed routes (the mock card top-up) as the wallet itself. The
// key never leaves Node; a fresh ephemeral key signs the request and expires after five minutes.
import { isAddress, sha256, zeroAddress, type Hex } from "viem";
import type { Item } from "./shop.mts";
import { remoteOrigin } from "./target.mts";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export type AuthLink = { type: "SIGNER" | "ECDSA_EPHEMERAL" | "ECDSA_SIGNED_ENTITY"; payload: string; signature: string };

/** What the request signs (ADR-44 v6): `method:path` lowercased, then the timestamp and the metadata as they are. */
export function requestPayload(method: string, path: string, timestamp: string, metadata: string): string {
  return `${`${method}:${path}`.toLowerCase()}:${timestamp}:${metadata}`;
}

/** The `x-identity-*` headers for one request to `path` (the URL's path, as the server sees it). `about`: its metadata. */
export async function signedHeaders(key: Hex, method: string, path: string, now = Date.now(), about: Record<string, string> = {}): Promise<Record<string, string>> {
  const timestamp = String(now);
  const metadata = JSON.stringify(about);
  const chain = await signedLinks(key, requestPayload(method, path, timestamp, metadata), now);
  const headers: Record<string, string> = { "x-identity-timestamp": timestamp, "x-identity-metadata": metadata };
  chain.forEach((link, i) => (headers[`x-identity-auth-chain-${i}`] = JSON.stringify(link)));
  return headers;
}

async function signedLinks(key: Hex, payload: string, now: number): Promise<AuthLink[]> {
  const wallet = privateKeyToAccount(key);
  const ephemeral = privateKeyToAccount(generatePrivateKey());
  const expiration = new Date(now + 5 * 60_000).toISOString();
  const login = ["Decentraland Login", `Ephemeral address: ${ephemeral.address.toLowerCase()}`, `Expiration: ${expiration}`].join("\n");
  return [
    { type: "SIGNER", payload: wallet.address.toLowerCase(), signature: "" },
    { type: "ECDSA_EPHEMERAL", payload: login, signature: await wallet.signMessage({ message: login }) },
    { type: "ECDSA_SIGNED_ENTITY", payload, signature: await ephemeral.signMessage({ message: payload }) },
  ];
}

/** The API unsubscribes every item if both selectors are missing. Build only the single-item request. */
async function itemNotice(method: "GET" | "DELETE", origin: string, configured: string | undefined, buyer: Hex, key: Hex, item: Item) {
  const { contract, itemId } = item ?? {};
  if (typeof contract !== "string" || !isAddress(contract) || contract === zeroAddress ||
      typeof itemId !== "string" || !/^(?:0|[1-9]\d{0,77})$/.test(itemId)) throw new Error("Expected one item for the notification");
  if (origin !== remoteOrigin(configured)) throw new Error("The notification belongs to a different site");
  if (privateKeyToAccount(key).address.toLowerCase() !== buyer.toLowerCase()) throw new Error("Expected B's test wallet");
  const path = "/shop-api/v1/notify-requests";
  const scope = { contractAddress: contract, itemId };
  const url = origin + path + "?" + new URLSearchParams(scope);
  const headers = await signedHeaders(key, method, path, Date.now(), { origin, ...scope });
  const reply = await fetch(url, { method, redirect: "error", headers, signal: AbortSignal.timeout(20_000) });
  if (reply.status !== 200) {
    await reply.body?.cancel().catch(() => {});
    throw new Error("The Shop refused the notification change (HTTP " + reply.status + ")");
  }
  return reply.json().catch(() => null);
}

export async function readItemNotice(origin: string, configured: string | undefined, buyer: Hex, key: Hex, item: Item,
  email: string, earlier?: string) {
  const result = await itemNotice("GET", origin, configured, buyer, key, item);
  if (result?.subscribed === false && result.email === undefined) return "absent";
  if (result?.subscribed !== true || typeof result.email !== "string" || !result.email)
    throw new Error("Could not verify the notification status");
  return result.email === email ? "pending" : result.email === earlier ? "earlier" : "other";
}

export async function clearItemNotice(origin: string, configured: string | undefined, buyer: Hex, key: Hex, item: Item) {
  const result = await itemNotice("DELETE", origin, configured, buyer, key, item);
  if (result?.unsubscribed !== 0 && result?.unsubscribed !== 1) throw new Error("Could not verify the item notification change");
  return result.unsubscribed as number;
}

/** Sites' v3 profile with no attached files. Its one raw block has a CIDv1 with a SHA-256 digest. */
export function profileEntity(pointer: string, metadata: unknown, timestamp: number) {
  const json = JSON.stringify({ version: "v3", type: "profile", pointers: [pointer.toLowerCase()], timestamp, content: [], metadata });
  const bytes = new TextEncoder().encode(json);
  if (bytes.length > 262_144) throw new Error("the profile exceeds a single content block");
  const cid = [1, 0x55, 0x12, 32, ...sha256(bytes, "bytes")];
  const bits = cid.map((n) => n.toString(2).padStart(8, "0")).join("");
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const id = "b" + bits.replace(/.{1,5}/g, (chunk) => alphabet[parseInt(chunk.padEnd(5, "0"), 2)]!);
  return { id, json };
}

export function profileOrigin(origin: string, configured?: string) {
  const url = new URL(origin);
  if (url.origin === origin && ["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
  if (origin !== remoteOrigin(configured)) throw new Error("the profile is for a different site");
}

/** Only the account that ran the purchase can put its own saved profile back. */
export async function publishProfile(origin: string, configured: string | undefined, account: Hex, key: Hex, metadata: unknown) {
  profileOrigin(origin, configured);
  if (privateKeyToAccount(key).address.toLowerCase() !== account.toLowerCase()) throw new Error("the profile belongs to another account");
  const now = Date.now();
  const { id, json } = profileEntity(account, metadata, now);
  const links = await signedLinks(key, id, now);
  const form = new FormData();
  form.append("entityId", id);
  links.forEach((link, i) => {
    for (const [field, value] of Object.entries(link)) form.append(`authChain[${i}][${field}]`, value);
  });
  form.append(id, new Blob([json]), id);
  const result = await fetch(`${origin}/content/entities`, { method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(15_000) });
  await result.body?.cancel();
  if (!result.ok) throw new Error(`the site refused to restore the saved profile (HTTP ${result.status})`);
  return id;
}

async function answered<T>(what: string, res: Response): Promise<T> {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} answered ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/** POSTs JSON to `url` signed as the key's wallet; throws with the server's answer unless it is 2xx. `path`: what is signed, where
 * the site checks another path than the URL's. */
export async function signedPost<T>(key: Hex, url: string, body: unknown, { path = new URL(url).pathname, about }: { path?: string; about?: Record<string, string> } = {}): Promise<T> {
  const headers = await signedHeaders(key, "post", path, Date.now(), about);
  const res = await fetch(url, { method: "POST", redirect: "error", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  return answered(`POST ${new URL(url).pathname}`, res);
}

/** GETs `url` signed as the key's wallet; throws with the server's answer unless it is 2xx. */
export async function signedGet<T>(key: Hex, url: string): Promise<T> {
  const { pathname } = new URL(url);
  return answered(`GET ${pathname}`, await fetch(url, { redirect: "error", headers: await signedHeaders(key, "get", pathname), signal: AbortSignal.timeout(20_000) }));
}
