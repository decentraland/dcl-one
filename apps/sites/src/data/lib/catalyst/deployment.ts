// The content server checks the CID of each uploaded file and the signature of the entity CID.
import { hashV1 as contentHash } from "@dcl/hashing";
import type { AuthIdentity, AuthLink } from "@web-core/auth/identity";

// TextEncoder can come from another realm. The hashing library checks the
// local Uint8Array constructor, so normalize only foreign views.
export function hashV1(bytes: Uint8Array) {
  return contentHash(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

export type BuiltEntity = { entityId: string; files: Map<string, Uint8Array>; entity: Record<string, unknown> };

/** DeploymentBuilder.buildEntity: `v3` entity JSON over the files' hashes; the JSON is itself a file. */
export async function buildEntity(opts: {
  type: string;
  pointers: string[];
  files: Map<string, Uint8Array>;
  metadata: unknown;
  timestamp: number;
}): Promise<BuiltEntity> {
  const files = new Map<string, Uint8Array>();
  const content: { file: string; hash: string }[] = [];
  for (const [name, bytes] of opts.files) {
    const hash = await hashV1(bytes);
    content.push({ file: name, hash });
    files.set(hash, bytes);
  }
  const entity = { version: "v3", type: opts.type, pointers: opts.pointers, timestamp: opts.timestamp, content, metadata: opts.metadata };
  const entityFile = new TextEncoder().encode(JSON.stringify(entity));
  const entityId = await hashV1(entityFile);
  files.set(entityId, entityFile);
  return { entityId, files, entity };
}

/** `Authenticator.signPayload(identity, entityId)`: the auth chain plus the ephemeral key's signature of the id. */
export async function signEntityId(identity: AuthIdentity, entityId: string): Promise<AuthLink[]> {
  const { privateKeyToAccount } = await import("viem/accounts");
  const signature = await privateKeyToAccount(identity.ephemeral.privateKey).signMessage({ message: entityId });
  return [...identity.authChain, { type: "ECDSA_SIGNED_ENTITY", payload: entityId, signature }];
}

/** The content server's answer to a deployment it didn't take: `detail` is its body, which says why. */
export class DeploymentRefused extends Error {
  readonly status: number;
  readonly detail: string;
  constructor(status: number, detail: string) {
    super(`The content server refused the deployment (${status})${detail ? ": " + detail : ""}`);
    this.name = "DeploymentRefused";
    this.status = status;
    this.detail = detail;
  }
}

/** ContentClient.deploy: multipart `entityId`, `authChain[i][…]` and one part per file named by its hash. */
export async function deployEntity(opts: {
  contentUrl: string;
  built: BuiltEntity;
  authChain: AuthLink[];
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const form = new FormData();
  form.append("entityId", opts.built.entityId);
  opts.authChain.forEach((link, i) => {
    form.append(`authChain[${i}][type]`, link.type);
    form.append(`authChain[${i}][payload]`, link.payload);
    form.append(`authChain[${i}][signature]`, link.signature);
  });
  for (const [hash, bytes] of opts.built.files) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append(hash, new Blob([copy.buffer]), hash);
  }
  const res = await (opts.fetchImpl ?? fetch)(`${opts.contentUrl}/entities`, { method: "POST", body: form });
  if (!res.ok) {
    const detail = await res.text().catch(() => null);
    throw new DeploymentRefused(res.status, detail ?? "");
  }
  await res.body?.cancel().catch(() => {});
}
