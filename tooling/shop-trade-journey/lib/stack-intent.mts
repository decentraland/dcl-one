import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Hex, zeroHash } from "viem";
import { draft, same, type Terms } from "./amoy-intent.mts";
import { AMOY } from "./places.mts";
import { requestPayload } from "./signed.mts";
import type { Rpc } from "./stack-store.mts";

export function requireTrade(value: unknown): asserts value {
  if (!value) throw Error("Local trade refused");
}

export function walletDeadline() {
  const end = new Date();
  end.setTime(end.getTime() + 30 * 86_400_000);
  // A clock change moves the hour at which the expiry passes to the next day.
  requireTrade(end.getHours() !== 23 || end.getMinutes() < 45);
  return end.setHours(23, 59, 59, 0) / 1000;
}

export function walletDraft(t: Terms, action: "list" | "offer" | "reprice", effective: string, salt: Hex, deadline: number) {
  requireTrade(walletDeadline() === deadline && +effective <= Date.now() / 1000 &&
    String(Number(effective)) === effective && t.token === "1" && !t.signerIndex && !t.otherIndex);
  const base = draft(t, action, effective, salt);
  const typed = structuredClone(base.typed);
  typed.message.checks.expiration = String(deadline);
  const post = (sig: Hex) => {
    const expected = base.post(sig, base.times);
    expected.checks.expiration = deadline * 1000;
    return expected;
  };
  return {
    typed: structuredClone(typed), post,
    check(input: unknown) { same(input, typed); },
    checkPost(sig: Hex, input: unknown) {
      const expected = post(sig);
      const { effective, expiration } = (input as typeof expected).checks;
      for (const [actual, ms] of [[effective, base.times.effective], [expiration, deadline * 1000]])
        requireTrade(Number.isSafeInteger(actual) && Math.floor(Number(actual) / 1000) === Number(ms) / 1000);
      same(input, { ...expected, checks: { ...expected.checks, effective, expiration } });
    },
  };
}

export type TradePost = ReturnType<ReturnType<typeof walletDraft>["post"]>;
export const tradePath = "/shop-api/v1/trades";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export type TradeStatus = "unknown" | "open" | "sold" | "cancelled";

export function readStored(reply: unknown, post: TradePost) {
  const { id, createdAt } = (reply as { data: { id: string; createdAt: number } }).data;
  requireTrade(uuid.test(id) && Number.isSafeInteger(createdAt) && Math.abs(Date.now() - createdAt) < 90_000);
  const data = { ...post, id, createdAt, contract: AMOY.marketplace };
  same(reply, { ok: true, data });
  return { id, check(value: unknown, status: TradeStatus) {
    same(value, { ok: true, data: { ...data, status } });
  } };
}

export function validIdentity(headers: Record<string, string>, who: Hex) {
  const timestamp = headers["x-identity-timestamp"], metadata = headers["x-identity-metadata"];
  requireTrade(/^\d{13}$/.test(timestamp) && Math.abs(Date.now() - Number(timestamp)) < 90_000 &&
    Object.keys(headers).filter(k => k.startsWith("x-identity-")).length === 5);
  requireTrade(isDeepStrictEqual(JSON.parse(metadata), { signer: "dcl:marketplace", intent: "dcl:create-trade" }));
  const [first, login, signed] = [0, 1, 2].map(n => JSON.parse(headers["x-identity-auth-chain-" + n]));
  same(first, { type: "SIGNER", payload: who, signature: "" });
  requireTrade(login.type === "ECDSA_EPHEMERAL" && signed.type === "ECDSA_SIGNED_ENTITY" &&
    signed.payload === requestPayload("POST", tradePath, timestamp, metadata));
}

// Once for each stored UUID, and never more than the case stores. Reserve before the first asynchronous operation, even on failure.
export function clockStep(root: string, rpc: Rpc, ring: (second: number) => void, active: () => boolean, trades = 1) {
  const used = new Set<string>();
  return async (id: string, effective: number) => {
    requireTrade(used.size < trades && !used.has(id));
    used.add(id);
    const suffix = used.size === 1 ? "" : "-" + used.size;
    const block = async () => await rpc("eth_getBlockByNumber", ["latest", false]) as {
      hash: Hex; number: Hex; timestamp: Hex; parentHash: Hex; transactions: Hex[];
    };
    requireTrade(active() && uuid.test(id));
    const prior = await block();
    const now = Math.floor(Date.now() / 1000);
    const time = Math.max(now, effective, Number(prior.timestamp) + 1);
    requireTrade(active() && Number.isSafeInteger(time) && time <= now + 5 && effective <= now);
    const record = (phase: string, { hash, number }: typeof prior) => {
      requireTrade(/^0x[0-9a-f]{64}$/.test(hash) && hash !== zeroHash);
      writeFileSync(join(root, "trade-clock-" + phase + suffix), JSON.stringify({ phase, id, time, height: number, hash }),
        { flag: "wx", flush: true, mode: 0o600 });
    };
    record("reserved", prior);
    ring(time);
    ring(time + 1);
    await rpc("evm_setNextBlockTimestamp", [time]);
    requireTrade(active());
    await rpc("evm_mine", []);
    const after = await block();
    requireTrade(active() && after.parentHash === prior.hash && after.hash !== prior.hash &&
      BigInt(after.number) === BigInt(prior.number) + 1n && Number(after.timestamp) === time &&
      Array.isArray(after.transactions) && !after.transactions.length);
    record("mined", after);
    console.log("Local clock advanced. This run measures no index delay.");
    return BigInt(after.number);
  };
}

export function admission(ticket: string) {
  let phase = "empty";
  let reserved: { post: TradePost; headers: Record<string, string> };
  function consume(expected: string) {
    const current = phase;
    phase = "closed";
    requireTrade(current === expected);
  }
  return {
    reserve(post: TradePost, headers: Record<string, string>) {
      consume("empty");
      validIdentity(headers, post.signer);
      reserved = structuredClone({ post, headers });
      phase = "reserved";
    },
    take(body: unknown, fields: Record<string, unknown>) {
      consume("reserved");
      const headers = Object.fromEntries(Object.entries(fields).filter(([k]) => k.startsWith("x-identity-")));
      requireTrade(isDeepStrictEqual(headers, reserved.headers) && isDeepStrictEqual(body, reserved.post));
      validIdentity(reserved.headers, reserved.post.signer);
      phase = "admitted";
      return ticket;
    },
    stored() { consume("admitted"); },
  };
}
