// An account that signs in by email. The site keeps its key with a service, and signs for it when its page asks, with no
// wallet window. Here each of those requests is judged first, as a wallet's is, and only then goes on to the site.
import type { APIResponse, BrowserContext, Page } from "playwright-core";
import { stringToHex, verifyTypedData, type Hex } from "viem";
import { asSigned, type TypedData } from "./asked.mts";
import { guarded } from "./browser.mts";
import type { StepTools } from "./evidence.mts";
import { taggedInbox } from "./env.mts";
import { watchFor, type Inbox, type Watch } from "./inbox.mts";
import { codeTurn } from "./login-codes.mts";
import { plainError } from "./report.mts";
import { SEPOLIA } from "./places.mts";
import { answer, domainChain, type TestnetWallet } from "./wallet.mts";

/** Where an account's codes are mailed, and how they are read. */
export type Mail = { checkLogin?(): void; /** What the login service answered last: 0 for nothing, undefined where nobody watches. */ loginStatus?(): number | undefined; address: string; watch(): Promise<Watch>; turn?(): ReturnType<typeof codeTurn> };
export const mailFor = (inbox: Inbox, tag: string): Mail => {
  const address = taggedInbox(inbox.address, tag);
  return { address, watch: () => watchFor(inbox, address), turn: () => codeTurn(address) };
};
/** One that signed in once: its address, and what its browser kept, with which other windows are signed in too. */
export type EmailAccount = { loginReads?: ReturnType<typeof import("./email-gate.mts").emailDiagnostics>["refused"]; address: Hex; storage: Awaited<ReturnType<BrowserContext["storageState"]>> };

const SIGNER = "/internal/thirdweb-sign";
/** The service itself, for what a page would have signed or sent there without the site. */
const SERVICE = (url: URL) => /(^|\.)thirdweb\.com$/.test(url.hostname) && /\/(sign|send|transactions)/.test(url.pathname);

/** What the page asks the site to sign, as it would ask a wallet. */
export function askedOfWallet(body: { kind?: unknown; from?: unknown; message?: unknown; typedData?: unknown; chainId?: unknown } | null): { method: string; params: unknown[] } {
  if (typeof body?.from === "string" && body.kind === "message" && typeof body.message === "string") return { method: "personal_sign", params: [stringToHex(body.message), body.from] };
  if (typeof body?.from === "string" && body.kind === "typedData" && body.typedData) {
    // The service signs for the chain it is told, whatever the data says.
    const chain = domainChain(asSigned(body.typedData as TypedData).domain);
    if (chain !== body.chainId) throw new Error(`the page asks to sign data of chain ${chain} for chain ${body.chainId}`);
    return { method: "eth_signTypedData_v4", params: [body.from, JSON.stringify(body.typedData)] };
  }
  throw new Error("the page asks the site to sign something that isn't a message or typed data");
}

/** Every signature that a page of `context` asks for goes through `wallet`. `cut`: gets what it would have had signed elsewhere. */
export async function signsByEmail(context: Pick<BrowserContext, "route">, wallet: TestnetWallet, cut: string[]): Promise<void> {
  await context.route((url) => url.pathname === SIGNER, guarded(async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    let real: APIResponse | undefined;
    const sign = async (): Promise<Hex> => {
      const body = route.request().postDataJSON() as { kind?: string; typedData?: TypedData };
      const typed = wallet.chainId() === SEPOLIA.chain.id && body?.kind === "typedData" ? body.typedData : undefined;
      real = await route.fetch({ maxRedirects: 0, maxRetries: 0 }).catch(() => {
        cut.push("email-signer-unavailable");
        throw new Error("the site didn't answer");
      });
      if (real.status() >= 300 && real.status() < 400) {
        real = undefined;
        cut.push("a redirect from the signer");
        throw new Error("the signer redirected the request");
      }
      const { signature } = (await real.json().catch(() => ({}))) as { signature?: Hex };
      if (!real.ok() || !signature) throw new Error(`the site signed nothing, and answered ${real.status()}`);
      if (typed && !await verifyTypedData({ ...typed, signature, address: wallet.address } as never).catch(() => false)) {
        real = undefined;
        cut.push("a signature that does not match the typed data");
        throw new Error("unexpected signature");
      }
      return signature;
    };
    let refused: string | undefined;
    try {
      refused = (await answer(wallet, askedOfWallet(route.request().postDataJSON() as never), undefined, sign)).error?.message;
    } catch {
      cut.push("email-request-refused");
      refused = "refused";
    }
    // The site's own answer reaches the page as it is, a failure too.
    return real ? route.fulfill({ response: real }) : route.fulfill({ status: 403, json: { error: refused ?? "refused" } });
  }));
  await context.route(SERVICE, guarded((route) => {
    if (route.request().method() !== "POST") return route.fallback();
    cut.push("email-service-refused");
    return route.abort();
  }));
}

/** Where a page keeps what the service signs with for the account, apart from its session on the site. */
const KEPT = "dcl:auth:thirdweb:v1";
/** `page`'s browser no longer has it, and is still signed in. */
export const losesSigner = (page: Page): Promise<void> => page.evaluate((kept) => localStorage.removeItem(kept), KEPT);

type Typed = { domain: object; types: object; primaryType: string; message: object };
/** The site's own signature of `data` for `from`, which `page` is signed in as. Asked for by the run, for what it stages: no
 * page asks for it, so no wallet judges it. */
export async function signedBySite(page: Page, from: Hex, data: Typed, chainId: number): Promise<Hex> {
  const typedData = JSON.parse(JSON.stringify(data, (_, x) => (typeof x === "bigint" ? String(x) : x))) as Typed;
  const token = await page.evaluate((kept) => (JSON.parse(localStorage.getItem(kept) ?? "null") as { token?: string } | null)?.token ?? null, KEPT);
  if (!token) throw new Error("the page isn't signed in by email");
  const answer = await page.context().request.post(new URL(SIGNER, page.url()).href, { data: { kind: "typedData", token, from: from.toLowerCase(), typedData, chainId } }).catch((e: Error) => {
    // The rest of what it says is the request, with its headers.
    throw new Error(`the site signed nothing: ${plainError(e).split("\n")[0]}`);
  });
  const { signature } = (await answer.json().catch(() => ({}))) as { signature?: Hex };
  if (!answer.ok() || !signature) throw new Error(`the site signed nothing, and answered ${answer.status()}`);
  if (!(await verifyTypedData({ ...data, address: from, signature } as never))) throw new Error("the site signed it as another account, or signed something else");
  return signature;
}

const turns = new Map<string, Promise<void>>();
/** Runs `work` once nothing else runs for the same address: which of two windows a code was mailed for can't be told. */
export function inTurn<T>(address: string, work: () => Promise<T>): Promise<T> {
  const mine = (turns.get(address) ?? Promise.resolve()).then(work);
  turns.set(address, mine.then(() => {}, () => {}));
  return mine;
}

const CODE_MS = 120_000;
/** On the login page: gives the address, and types the code that is mailed to it. */
export async function givesCode(page: Page, mail: Mail, see: Pick<StepTools, "shot">): Promise<void> {
  await page.getByTestId("email-input").waitFor({ timeout: 30_000 });
  return inTurn(mail.address, () => typesCode(page, mail, see));
}
async function typesCode(page: Page, mail: Mail, see: Pick<StepTools, "shot">): Promise<void> {
  // From before it is asked for, so that no earlier code can be taken for this one.
  mail.checkLogin?.();
  const turn = await mail.turn?.();
  let asked = false, watch: Watch | undefined;
  try {
    watch = await mail.watch();
    mail.checkLogin?.();
    await page.getByTestId("email-input").fill(mail.address);
    await see.shot("the email address, before Continue");
    asked = true;
    await page.getByTestId("email-submit-button").click();
    const dialog = page.getByTestId("email-login-modal");
    const refused = page.locator('form [role="alert"]');
    await dialog.or(refused).first().waitFor({ timeout: 30_000 });
    if (!(await dialog.isVisible())) {
      // Any other failure leaves the count as it is, and the login can be tried again.
      if ([undefined, 429].includes(mail.loginStatus?.())) await turn?.refused();
      throw new Error(`the page refuses the address: ${(await refused.innerText()).replaceAll(mail.address, "the address")}`);
    }
    await see.shot("the page asks for the code it mailed");
    const { code } = await watch.code(CODE_MS);
    await page.getByTestId("otp-input-0").click();
    mail.checkLogin?.();
    await page.keyboard.type(code, { delay: 60 });
  } finally {
    watch?.close();
    if (!asked) await turn?.unused();
  }
}
