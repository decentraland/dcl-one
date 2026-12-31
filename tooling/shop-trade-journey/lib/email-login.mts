import { isAddress, verifyMessage, type Hex } from "viem";
import type { Page } from "playwright-core";
import type { TestnetWallet } from "./wallet.mts";

export const initiate = "https://api.thirdweb.com/v1/auth/initiate";
export const complete = "https://api.thirdweb.com/v1/auth/complete";

export function atLogin(page: Page, origin: string) {
  const url = new URL(page.url());
  if (url.origin !== origin || url.pathname !== "/auth/login" || url.username || url.password) throw new Error("email-login-origin");
}

type Fields = Record<string, unknown>;
export function loginExchange(page: Page, origin: string, wallet: TestnetWallet, email: string, beforeLogin?: (account: Hex, token: string) => Promise<void>) {
  let phase = "start";
  let token: string;
  let address: Hex;
  return {
    async exchange(url: string, body: Fields, send: () => Promise<Fields>) {
      atLogin(page, origin);
      if (!wallet.holds || !wallet.signsIn || body.email !== email || body.method !== "email") throw new Error("email-login-unexpected");
      if (url === initiate && phase === "start" && Object.keys(body).length === 2) {
        phase = "initiating";
        await send();
        phase = "code";
      } else if (url === complete && phase === "code" && Object.keys(body).length === 3 && typeof body.code === "string" && /^\d{6}$/.test(body.code)) {
        phase = "completing";
        const auth = await send();
        if (typeof auth.walletAddress !== "string" || !isAddress(auth.walletAddress) || typeof auth.token !== "string" || !auth.token)
          throw new Error("email-login-session");
        token = auth.token;
        address = auth.walletAddress;
        phase = "challenge";
      } else throw new Error("email-login-order");
    },
    async challenge(body: Fields, sign: () => Promise<Hex>) {
      atLogin(page, origin);
      const message = body.message;
      if (phase !== "challenge" || !wallet.holds || !wallet.signsIn || Object.keys(body).length !== 5 ||
          body.kind !== "message" || body.chainId !== 1 || typeof body.from !== "string" || body.from.toLowerCase() !== address.toLowerCase() ||
          body.token !== token || typeof message !== "string") throw new Error("email-login-challenge");
      const [purpose, ephemeral, expiration, ...rest] = message.split("\n");
      const end = Date.parse(expiration?.slice(12) ?? "");
      if (purpose !== "Decentraland Login" || rest.length || !/^Ephemeral address: 0x[a-f0-9]{40}$/.test(ephemeral ?? "") ||
          !Number.isFinite(end) || expiration !== "Expiration: " + new Date(end).toISOString() ||
          Math.abs(end - Date.now() - 30 * 86_400_000) > 60_000) throw new Error("email-login-format");
      phase = "signing";
      delete wallet.signsIn;
      await beforeLogin?.(address, token);
      const signature = await sign();
      if (!await verifyMessage({ address, message, signature })) throw new Error("email-login-signature");
      wallet.address = address;
      phase = "done";
    },
    finish() {
      const url = new URL(page.url());
      if (phase !== "done" || url.origin !== origin || !/^\/shop(?:\/|$)/.test(url.pathname)) throw new Error("email-login-incomplete");
    },
  };
}
