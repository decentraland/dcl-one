import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";

import type { AuthIdentity } from "../auth/types";
import { hashV1 } from "./entity";
import { DeployAnswerLostError, deployProfileFromDefault, profileAvatarFrom, randomDefaultProfile } from "./profile-deploy";

const SIGNER = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";
const PEER = "https://peer.example.org";
const EPHEMERAL_KEY = `0x${"12".repeat(32)}` as const;
const identity: AuthIdentity = {
  signer: SIGNER,
  ephemeral: { address: privateKeyToAccount(EPHEMERAL_KEY).address, privateKey: EPHEMERAL_KEY },
  expiration: "2999-01-01T00:00:00.000Z",
  authChain: [
    { type: "SIGNER", payload: SIGNER, signature: "" },
    { type: "ECDSA_EPHEMERAL", payload: "Decentraland Login\nEphemeral address: x", signature: "0xsig" },
  ],
};

function defaultEntity() {
  const entity = {
    metadata: {
      avatars: [
        {
          name: "default12",
          avatar: {
            bodyShape: "dcl://base-avatars/BaseMale",
            eyes: { color: { r: 0.1, g: 0.2, b: 0.3 } },
            wearables: ["dcl://base-avatars/eyebrows_00"],
            snapshots: { face256: "Qm" },
            emotes: [{ slot: 0, urn: "wave" }],
          },
        },
      ],
    },
  };
  return entity;
}

type Answers = { account?: () => Response; dao?: () => Response; default?: () => Response; deploy?: () => Response };

/**
 * A node answering the account's pointer, the default's pointer and the deployment, and the Decentraland peer's
 * profile read (no profile by default); it records each request.
 */
function node(answers: Answers = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/lambdas/profiles/")) {
      return (answers.dao ?? (() => Response.json({ error: "Not Found", message: "Profile not found" }, { status: 404 })))();
    }
    if (String(url).endsWith("/content/entities/active")) {
      const { pointers } = JSON.parse(String(init?.body)) as { pointers: string[] };
      if (pointers[0] === SIGNER) return (answers.account ?? (() => Response.json([])))();
      return (answers.default ?? (() => Response.json([defaultEntity()])))();
    }
    return (answers.deploy ?? (() => Response.json({ creationTimestamp: 1 })))();
  }) as unknown as typeof fetch;
  const deployment = () => calls.find((call) => call.url.endsWith("/content/entities"));
  return { fetchImpl, calls, deployment };
}

describe("randomDefaultProfile", () => {
  it("takes body type A from the male defaults 81-160 and B from the female 1-80", () => {
    expect(randomDefaultProfile("A", () => 0)).toBe("default81");
    expect(randomDefaultProfile("A", () => 0.9999)).toBe("default160");
    expect(randomDefaultProfile("B", () => 0)).toBe("default1");
    expect(randomDefaultProfile("B", () => 0.9999)).toBe("default80");
  });
});

describe("profileAvatarFrom", () => {
  it("makes the default the account's, keeping its other features", () => {
    const source = defaultEntity();
    expect(profileAvatarFrom(source, "Ada", SIGNER)).toEqual({
      name: "Ada",
      ethAddress: SIGNER,
      userId: SIGNER,
      version: 1,
      tutorialStep: 0,
      hasClaimedName: false,
      hasConnectedWeb3: true,
      avatar: {
        bodyShape: "urn:decentraland:off-chain:base-avatars:BaseMale",
        eyes: { color: { r: 0.1, g: 0.2, b: 0.3 } },
        wearables: ["urn:decentraland:off-chain:base-avatars:eyebrows_00"],
        emotes: [],
      },
    });
  });

});

describe("deployProfileFromDefault", () => {
  it("deploys the account's profile, signed by its session, to the node's content", async () => {
    const { fetchImpl, deployment } = node();
    const entityId = await deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl });
    const form = deployment()?.init?.body as FormData;
    expect(form.get("entityId")).toBe(entityId);
    expect(form.get("authChain[0][type]")).toBe("SIGNER");
    expect(form.get("authChain[2][type]")).toBe("ECDSA_SIGNED_ENTITY");
    expect(form.get("authChain[2][payload]")).toBe(entityId);
    const file = new Uint8Array(await (form.get(entityId) as File).arrayBuffer());
    expect(await hashV1(file)).toBe(entityId);
  });

  it("deploys a profile entity at the account's pointer with the named avatar", async () => {
    const { fetchImpl, deployment } = node();
    const entityId = await deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl, now: () => 7 });
    const form = deployment()?.init?.body as FormData;
    const entity = JSON.parse(await (form.get(entityId) as File).text());
    expect(entity).toMatchObject({ version: "v3", type: "profile", pointers: [SIGNER], timestamp: 7, content: [] });
    expect(entity.metadata.avatars[0]).toMatchObject({ name: "Ada", userId: SIGNER });
  });

  it("deploys nothing over a named profile the account already has", async () => {
    const named = { id: "bafkreiexisting", metadata: { avatars: [{ name: "Grace" }] } };
    const { fetchImpl, deployment } = node({ account: () => Response.json([named]) });
    await expect(deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl })).rejects.toThrow(
      /already has a profile/,
    );
    expect(deployment()).toBeUndefined();
  });

  it("deploys nothing when the Decentraland peer can't say", async () => {
    const { fetchImpl, deployment } = node({ dao: () => new Response("unavailable", { status: 503 }) });
    await expect(deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl })).rejects.toThrow(
      /nothing was saved/,
    );
    expect(deployment()).toBeUndefined();
  });

  it("fails when the default can't be found, before deploying anything", async () => {
    const { fetchImpl, deployment } = node({ default: () => Response.json([]) });
    await expect(deployProfileFromDefault({ identity, defaultProfile: "default999", name: "Ada", daoPeer: PEER, fetchImpl })).rejects.toThrow(
      /default999 was not found/,
    );
    expect(deployment()).toBeUndefined();
  });

  it("fails on a default without a usable avatar, before deploying anything", async () => {
    const { fetchImpl, deployment } = node({ default: () => Response.json([{ metadata: { avatars: [{ avatar: {} }] } }]) });
    await expect(deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl })).rejects.toThrow(
      /no usable avatar/,
    );
    expect(deployment()).toBeUndefined();
  });

  it("fails with the node's reason when the deployment is refused", async () => {
    const { fetchImpl } = node({ deploy: () => Response.json({ errors: ["The name is not valid"] }, { status: 400 }) });
    await expect(deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl })).rejects.toThrow(
      /400.*The name is not valid/,
    );
  });

  it("reads the default from the Decentraland peer", async () => {
    const { fetchImpl, calls } = node();
    await deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl });
    const read = calls.find((call) => call.init?.body === JSON.stringify({ pointers: ["default12"] }));
    expect(read?.url).toBe(`${PEER}/content/entities/active`);
  });

  it("deploys nothing when the node's network names no Decentraland peer", async () => {
    const { fetchImpl, deployment } = node();
    await expect(
      deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: null, fetchImpl }),
    ).rejects.toThrow(/nothing was saved/);
    expect(deployment()).toBeUndefined();
  });

  it("tells a deployment whose answer was lost from a refusal", async () => {
    const { fetchImpl } = node({
      deploy: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await expect(
      deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl }),
    ).rejects.toBeInstanceOf(DeployAnswerLostError);
  });

  it.each([502, 504])("counts a %i to the deployment as a lost answer, since the node may have committed", async (status) => {
    const { fetchImpl, deployment } = node({ deploy: () => new Response("gateway", { status }) });
    await expect(
      deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl }),
    ).rejects.toBeInstanceOf(DeployAnswerLostError);
    expect(deployment()).toBeDefined();
  });

  it("does not count a refusal or a failure before the deployment as a lost answer", async () => {
    const refused = node({ deploy: () => new Response("bad", { status: 400 }) });
    const missing = node({ default: () => Response.json([]) });
    for (const { fetchImpl } of [refused, missing]) {
      const failure = await deployProfileFromDefault({ identity, defaultProfile: "default12", name: "Ada", daoPeer: PEER, fetchImpl }).catch(
        (err: unknown) => err,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(DeployAnswerLostError);
    }
  });
});
