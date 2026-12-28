import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { buildEphemeralMessage } from "@/data/lib/auth/identity";
import { NATIVE_SECRET_HEADER, nativeReaderHash } from "@/data/lib/auth/native-request";

import { action, loader } from "./internal.native-auth-relay";

const RELAY = "http://localhost/internal/native-auth-relay";
const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const EPHEMERAL = "0x00000000000000000000000000000000000000ab";
const SECRET = "22".repeat(32);

let serial = 0;
function nextId(): string {
  serial += 1;
  return `123e4567-e89b-42d3-a456-${String(serial).padStart(12, "0")}`;
}

async function approval(id: string, over: Record<string, unknown> = {}) {
  const expiration = new Date(Date.now() + 3_600_000).toISOString();
  const signature = await account.signMessage({ message: buildEphemeralMessage(EPHEMERAL, new Date(expiration)) });
  return { id, signer: account.address, signature, ephemeral: EPHEMERAL, expiration, reader: nativeReaderHash(SECRET), ...over };
}

function post(body: unknown) {
  return action({
    request: new Request(RELAY, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
}

function read(id: string, secret?: string) {
  return loader({
    request: new Request(`${RELAY}?id=${id}`, { headers: secret ? { [NATIVE_SECRET_HEADER]: secret } : {} }),
  });
}

describe("when the native sign-in relay is read", () => {
  it("should refuse a read that presents no requester secret", async () => {
    const id = nextId();
    expect((await post(await approval(id))).status).toBe(204);

    const refused = await read(id);

    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain(account.address);
  });

  it("should refuse another secret and keep the answer for its requester", async () => {
    const id = nextId();
    await post(await approval(id));

    const refused = await read(id, "33".repeat(32));
    const answered = await read(id, SECRET);

    expect(refused.status).toBe(403);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ signer: account.address, ephemeral: EPHEMERAL });
  });

  it("should hand an answer over only once", async () => {
    const id = nextId();
    await post(await approval(id));

    const first = await read(id, SECRET);
    const second = await read(id, SECRET);

    expect(first.status).toBe(200);
    expect(await first.json()).not.toHaveProperty("reader");
    expect(second.status).toBe(204);
  });
});

describe("when an approval reaches the native sign-in relay", () => {
  it("should refuse a signature the signer did not make", async () => {
    const id = nextId();
    const other = privateKeyToAccount(`0x${"44".repeat(32)}`);

    const refused = await post(await approval(id, { signer: other.address }));

    expect(refused.status).toBe(400);
    expect((await read(id, SECRET)).status).toBe(204);
  });

  it("should refuse a signature over another session key", async () => {
    const id = nextId();

    const refused = await post(await approval(id, { ephemeral: "0x00000000000000000000000000000000000000ac" }));

    expect(refused.status).toBe(400);
  });

  it("should refuse a delegation longer than a session", async () => {
    const id = nextId();
    const expiration = new Date(Date.now() + 31 * 24 * 3_600_000).toISOString();
    const signature = await account.signMessage({ message: buildEphemeralMessage(EPHEMERAL, new Date(expiration)) });

    const refused = await post(await approval(id, { expiration, signature }));

    expect(refused.status).toBe(400);
    expect((await read(id, SECRET)).status).toBe(204);
  });

  it("should refuse an approval that names no reader", async () => {
    const id = nextId();

    const refused = await post(await approval(id, { reader: undefined }));

    expect(refused.status).toBe(400);
  });

  it("should not replace an answer with one addressed to another requester", async () => {
    const id = nextId();
    await post(await approval(id));

    const refused = await post(await approval(id, { reader: nativeReaderHash("55".repeat(32)) }));

    expect(refused.status).toBe(409);
    expect((await read(id, SECRET)).status).toBe(200);
  });
});
