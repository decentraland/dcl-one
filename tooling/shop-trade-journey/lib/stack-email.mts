import { isDeepStrictEqual } from "node:util";
import { randomBytes, randomInt } from "node:crypto";
import { request as probe } from "node:http";
import { request } from "node:https";
import type { Page, Route } from "playwright-core";
import { type Hex } from "viem";
import { envelope, judge, type Fields } from "./amoy-intent.mts";
import { askedOfWallet } from "./email.mts";
import { initiate, complete, loginExchange } from "./email-login.mts";
import { pins, hex, type Network } from "./stack-cache.mts";
import { requireEmailStore } from "./stack-forks.mts";
import { laneCertificate, type LocalReads } from "./stack-gateway.mts";
import { relayOrigin, terms } from "./stack-send.mts";
import type { TestnetWallet } from "./wallet.mts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Local login refused");
}

export function cleanLogin(env: NodeJS.ProcessEnv) {
  check(!Object.keys(env).some(key => /^(?:E2E_|THIRDWEB_|IMAP_|INBOX_|SMTP_)/i.test(key)));
  check(env.NODE_POSTURE?.trim() !== "mirror");
}

export function localClient() {
  cleanLogin(process.env);
  return "local" + randomBytes(12).toString("hex");
}

export async function serverLock(web: number) {
  check(Number.isInteger(web) && web > 1024 && web <= 65535);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = probe({ host: "127.0.0.1", port: web, path: "/internal/thirdweb-sign", agent: false,
      method: "POST", signal: AbortSignal.timeout(5000) }, res => {
      res.on("error", reject).on("end", () => resolve(res.statusCode)).resume();
    });
    req.on("error", reject).end("{}");
  });
  check(status === 503);
}

export async function throughSite(origin: string, port: number, ca: Buffer, net: Network) {
  const { block, chain, hash } = pins[net];
  const url = relayOrigin(origin, port) + "/rpc/" + net;
  const calls = ["web3_clientVersion", "eth_chainId", "eth_getBlockByNumber"].map((method, id) =>
    ({ id, method, jsonrpc: "2.0", params: id === 2 ? [hex(block), false] : [] }));
  const text = await new Promise<string>((resolve, reject) => {
    const req = request(url, { method: "POST", ca, agent: false, signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json" } }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", part => {
        body += part;
        if (body.length > 512_000) res.destroy(Error("Oversized fork response"));
      }).on("error", reject).on("end", () => res.statusCode === 200 && res.complete ? resolve(body) : reject(Error()));
    });
    req.on("error", reject).end(JSON.stringify(calls));
  });
  const result = JSON.parse(text);
  check(Array.isArray(result) && result.length === 3 && result.every((r, i) => r.id === i && !r.error));
  check(/^anvil(?:\/|$)/i.test(result[0].result) && result[1].result === hex(chain) &&
    result[2].result?.hash === hash && result[2].result.number === hex(block));
}

// Check the same envelope as the paid email runner before asking the local two-call gate.
export async function emailIntent(account: Hex, collection: Hex, step: number, body: Fields, token: string) {
  check(step === 0 || step === 1);
  const t = { ...terms(account, collection), id: "UC-01i" };
  const { data } = await judge(t, step ? "buy" : "store", body, token);
  check(data && askedOfWallet(body).method === "eth_signTypedData_v4");
  const typed = body.typedData as ReturnType<typeof envelope>;
  const { EIP712Domain, ...expected } = envelope(t, step ? "store" : "mana", data, true).types;
  check(isDeepStrictEqual(typed.types, expected));
  return [body.from, JSON.stringify({ ...typed, types: { ...typed.types, EIP712Domain } })];
}

export const localLabel = "local, simulated login";
export function checkCode(url: string, value: unknown, code: string) {
  check(url !== complete || value === code);
}

export function authRequest(url: string, method: string, headers: Record<string, string>, client: string,
    origin: string, location: URL, main: boolean, redirected: boolean) {
  const sign = url === origin + "/internal/thirdweb-sign";
  check(main && !redirected && location.origin === origin && !location.username && !location.password &&
    headers.origin === origin && (sign || (location.pathname === "/auth/login" && (url === initiate || url === complete))));
  if (method === "OPTIONS") {
    check(!sign && headers["access-control-request-method"] === "POST" &&
      headers["access-control-request-headers"]?.replaceAll(" ", "") === "content-type,x-client-id");
    return "preflight";
  }
  check(method === "POST" && headers["content-type"] === "application/json" &&
    !headers.authorization && !headers["x-secret-key"] && (sign || headers["x-client-id"] === client));
  return sign ? "sign" : "login";
}

const used = new WeakSet<object>();
export function emailSession(reads: LocalReads, port: number, client: string) {
  const { store } = reads;
  requireEmailStore(store);
  const origin = relayOrigin("https://127.0.0.1:" + port, port);
  const { buyer, gate, collection } = store;
  laneCertificate(store, port);
  check(!used.has(store) && gate && /^local[a-f0-9]{24}$/.test(client));
  used.add(store);
  const address = "buyer-" + randomBytes(8).toString("hex") + "@example.test";
  const code = String(randomInt(100000, 1000000));
  const token = "local-simulated-" + randomBytes(16).toString("hex");
  let attached = false;
  return {
    reads,
    connect(page: Page, purchasing: () => boolean) {
      check(!attached);
      attached = true;
      const wallet = { holds: true, signsIn: false } as unknown as TestnetWallet;
      const login = loginExchange(page, origin, wallet, address);
      let step = 0;
      return {
        wallet,
        signed() { login.finish(); return true; },
        mail: { address, async watch() { return { close() {}, async code() { return { code, ms: 0 }; } }; } },
        async handle(route: Route) {
          const req = route.request(), url = req.url(), headers = req.headers();
          cleanLogin(process.env);
          requireEmailStore(store);
          const location = new URL(page.url());
          const action = authRequest(url, req.method(), headers, client, origin, location,
            req.frame() === page.mainFrame(), !!req.redirectedFrom());
          check(await page.evaluate(() => (window as Window & { __DCL_PUBLIC__?: { thirdwebClientId?: string } }).__DCL_PUBLIC__?.thirdwebClientId) === client);
          await store.verify();
          for (const net of ["amoy", "sepolia"] as const) await throughSite(origin, port, laneCertificate(store, port), net);
          requireEmailStore(store);
          const cors = { "access-control-allow-origin": origin, "access-control-allow-methods": "POST",
            "access-control-allow-headers": "content-type,x-client-id" };
          if (action === "preflight") {
            await route.fulfill({ status: 204, headers: cors });
            return true;
          }
          const body = req.postDataJSON();
          if (action === "login") {
            checkCode(url, body.code, code);
            const auth = { isNewUser: true, userId: "local", type: "email", token, walletAddress: buyer.address };
            await login.exchange(url, body, async () => auth);
            await route.fulfill({ json: url === initiate ? {} : auth, headers: cors });
          } else {
            let proof: Hex | undefined;
            if (body.kind === "message") {
              await login.challenge(body, async () => proof = await buyer.signMessage({ message: body.message }));
            } else {
              login.finish();
              check(purchasing() && location.pathname === "/shop/item/" + collection + "/0");
              proof = await gate.ask(port, await emailIntent(buyer.address, collection, step++, body, token));
            }
            check(proof);
            await route.fulfill({ json: { ["signature"]: proof } });
          }
          return true;
        },
      };
    },
  };
}
