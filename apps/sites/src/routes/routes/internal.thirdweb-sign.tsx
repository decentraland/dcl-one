import { data } from "react-router";

import {
  requireWalletForToken,
  signMessageEnclave,
  signTypedDataEnclave,
  ThirdwebError,
  type Eip712TypedData,
} from "@/data/lib/auth/thirdweb/api";
import { LOGIN_CHAIN_ID, thirdwebSecretKey } from "@/data/lib/auth/thirdweb/config";

import type { Route } from "./+types/internal.thirdweb-sign";


type SignBody =
  | { kind: "message"; token: string; from: string; message: string; chainId?: number }
  | {
      kind: "typedData";
      token: string;
      from: string;
      typedData: Eip712TypedData;
      chainId: number;
    };

function isChainId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

// POST only: an explicit GET answer keeps React Router's "no loader" error, and the
// stack it adds in development, out of the response, so dev and prod answer alike.
export function loader() {
  return Response.json({ ok: false, error: "method not allowed" }, { status: 405, headers: { allow: "POST" } });
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return data({ error: "method not allowed" }, { status: 405 });
  }
  // Only this site's pages call the proxy. A browser marks every fetch; a request without the mark is not a browser's.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") {
    return data({ error: "cross-site request" }, { status: 403 });
  }
  const secretKey = thirdwebSecretKey();
  if (!secretKey) {
    return data(
      {
        error:
          "Sign-in is not fully configured on this server (THIRDWEB_SECRET_KEY unset, or NODE_POSTURE is not mirror).",
      },
      { status: 503 },
    );
  }

  let body: SignBody;
  try {
    body = (await request.json()) as SignBody;
  } catch {
    return data({ error: "invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body.token !== "string" || typeof body.from !== "string") {
    return data({ error: "missing token/from" }, { status: 400 });
  }

  if (body.kind === "message") {
    if (typeof body.message !== "string" || (body.chainId !== undefined && !isChainId(body.chainId))) {
      return data({ error: "missing message or invalid chainId" }, { status: 400 });
    }
  } else if (body.kind === "typedData") {
    if (!body.typedData || !isChainId(body.chainId)) {
      return data({ error: "missing typedData/chainId" }, { status: 400 });
    }
  } else {
    return data({ error: "unknown sign kind" }, { status: 400 });
  }

  try {
    // The vendor call carries the server's secret key, so it must not be trusted to tie `from` to the token:
    // sign only for the wallet the token itself belongs to.
    let owner: string | null;
    try {
      owner = await requireWalletForToken(body.token, request.signal, secretKey);
    } catch (err) {
      if (err instanceof ThirdwebError && (err.status === 401 || err.status === 403)) owner = null;
      else throw err;
    }
    if (!owner) {
      return data({ error: "invalid session" }, { status: 401 });
    }
    if (owner !== body.from.toLowerCase()) {
      return data({ error: "from does not match the session's wallet" }, { status: 403 });
    }

    const signature =
      body.kind === "message"
        ? await signMessageEnclave(
            body.token,
            body.from,
            body.message,
            body.chainId ?? LOGIN_CHAIN_ID,
            request.signal,
            secretKey,
          )
        : await signTypedDataEnclave(body.token, body.from, body.typedData, body.chainId, request.signal, secretKey);
    return { signature };
  } catch (err) {
    if (err instanceof ThirdwebError) {
      return data({ error: err.message }, { status: err.status || 502 });
    }
    return data(
      { error: (err as Error)?.message ?? "sign failed" },
      { status: 502 },
    );
  }
}
