
import { isHex, recoverMessageAddress, recoverTypedDataAddress, toHex, type Hex } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";

import { isIdentityExpired } from "@/data/lib/auth/expiry";
import { requireMagicAccount } from "@/data/lib/auth/magic-session";
import type { SignInKind } from "@/data/lib/auth/signin-kind";
import type { Eip712TypedData, InAppSigner } from "@/data/lib/auth/thirdweb";
import type { AuthIdentity } from "@/data/lib/auth/types";
import { WalletError } from "@/data/lib/auth/wallet";

import {
  declaresDomainExactly,
  decodeSignatureMessage,
  domainUsesEip712Fields,
  isOpaqueSignatureMessage,
} from "./auth-request-params";

export const UNSUPPORTED_METHOD = 4200;

export type ApprovalSigner =
  | { kind: "browser" }
  | { kind: "in-app"; account: string }
  | { kind: "magic"; account: string };

export type SessionFacts = {
  identity: AuthIdentity | null;
  kind: (signer: string) => SignInKind | null;
  inAppSessionFor: (account: string) => boolean;
  hasMagicSession: () => boolean;
  now?: number;
};

export function approvalSignerFor(sender: string | null, facts: SessionFacts): ApprovalSigner {
  const { identity } = facts;
  if (!identity || isIdentityExpired(identity, facts.now)) return { kind: "browser" };
  const account = identity.signer.toLowerCase();
  if (sender && sender.toLowerCase() !== account) return { kind: "browser" };
  if (facts.kind(account) !== "managed") return { kind: "browser" };
  if (facts.inAppSessionFor(account)) return { kind: "in-app", account };
  if (facts.hasMagicSession()) return { kind: "magic", account };
  return { kind: "browser" };
}

function unsupported(message: string): never {
  throw new WalletError(message, UNSUPPORTED_METHOD);
}

function ownAccount(from: unknown, account: string): void {
  if (typeof from !== "string" || from.toLowerCase() !== account) {
    throw new WalletError("This account signs only for itself.", 4100);
  }
}

function chainIdNumber(raw: unknown): number | null {
  let id: number | null = null;
  if (typeof raw === "number") id = raw;
  else if (typeof raw === "string" && /^0x[0-9a-f]+$/i.test(raw)) id = parseInt(raw, 16);
  else if (typeof raw === "string" && /^[0-9]+$/.test(raw)) id = Number(raw);
  return id !== null && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function parseTypedData(data: unknown): Eip712TypedData {
  const parsed = typeof data === "string" ? (JSON.parse(data) as unknown) : data;
  if (!parsed || typeof parsed !== "object") unsupported("The typed data to sign is not an object.");
  return parsed as Eip712TypedData;
}

/**
 * What each EIP-712 domain field must hold to be signed as the card shows it. A declared domain encodes each field as
 * its EIP-712 type; an inferred one (viem's) includes `name` only as a string and the other fields only when present.
 * The chain id is passed on as a number (inAppTypedData), so any spelling chainIdNumber reads exactly is accepted.
 */
const DOMAIN_VALUE_CHECKS: Readonly<Record<string, (value: unknown) => boolean>> = {
  name: (value) => typeof value === "string",
  version: (value) => typeof value === "string" && value !== "",
  chainId: (value) => chainIdNumber(value) !== null,
  verifyingContract: (value) => typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value),
  salt: (value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value),
};

/**
 * Typed data whose signed domain is the domain the card shows. EIP-712 hashes the declared `types.EIP712Domain`, so
 * when the data declares it, the declaration must cover every displayed domain field exactly once with EIP-712's type
 * for it (a shown chain or verifying contract it leaves out would say nothing about what is signed). The domain may
 * only use the fields EIP-712 defines. Data that declares no domain struct is signed over the fields it shows.
 * See EIP-712's domainSeparator.
 */
export function checkTypedDataDomain(typedData: Eip712TypedData): void {
  const shown: unknown = typedData.domain;
  if (shown !== undefined && (!shown || typeof shown !== "object" || Array.isArray(shown))) {
    unsupported("The typed data's domain is not one this account can sign.");
  }
  const domain = (shown ?? {}) as Record<string, unknown>;
  const domainKeys = Object.keys(domain);
  if (!domainUsesEip712Fields(domainKeys)) unsupported("The typed data's domain has a field this account can't sign.");
  if (domainKeys.some((key) => !DOMAIN_VALUE_CHECKS[key]?.(domain[key]))) {
    unsupported("The typed data's domain has a value this account can't sign as shown.");
  }
  const declared = (typedData.types as Record<string, unknown> | undefined)?.EIP712Domain;
  if (declared === undefined) return;
  if (!declaresDomainExactly(declared, domainKeys)) {
    unsupported("The typed data's declared domain doesn't match the domain it shows.");
  }
}

const ARRAY_SUFFIX_RE = /(\[\d*\])+$/;

/**
 * A struct or field name encoders read alike. viem and ox take a referenced type's name as its leading run of letters,
 * digits and underscores (the pattern `^\w*`), so any other character would split what the card reads from what is
 * encoded; and a field name joins its type in the encoded schema, where punctuation would read as more fields.
 */
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FIELD_TYPE_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[\d*\])*$/;

const TYPED_DATA_MEMBERS: ReadonlySet<string> = new Set(["types", "domain", "primaryType", "message"]);

function scalarAccepts(type: string): ((value: unknown) => boolean) | null {
  const text = (value: unknown) => typeof value === "string";
  if (type === "bool") return (value) => typeof value === "boolean";
  if (type === "address" || type === "string" || type === "bytes") return text;
  const bytes = /^bytes(\d+)$/.exec(type);
  if (bytes) return Number(bytes[1]) >= 1 && Number(bytes[1]) <= 32 ? text : null;
  const int = /^u?int(\d*)$/.exec(type);
  if (!int) return null;
  const bits = int[1] === "" ? 256 : Number(int[1]);
  if (bits < 8 || bits > 256 || bits % 8 !== 0) return null;
  return (value) => typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/**
 * Typed data whose card shows only what its signature covers. The card renders the whole object, while a signer is
 * handed `types`, `domain`, `primaryType` and `message` only, and EIP-712 encodes only the members `types[primaryType]`
 * declares, recursively through structs and arrays of structs, each leaf as a plain value of its declared type; and of
 * `types` it signs only each field's `name` and `type`, for the declarations the primary type reaches. So this refuses:
 * any other top-level member; a declaration the primary type doesn't reach (other than `EIP712Domain`), or a field
 * declared with anything besides its name and type, or twice; a struct, field or type name that isn't an identifier
 * (with array dimensions for a type), which encoders would read differently; an undeclared member at any depth; a
 * struct or array where its type says otherwise; a field of a type EIP-712 doesn't define, or one holding an object or
 * array its encoder has no members to bind; and `EIP712Domain` as the primary type, which signs the domain alone while
 * the card still shows the message.
 * The card is the only review for an account the page signs for, so such data is refused rather than signed. See
 * EIP-712's encodeData.
 */
export function checkTypedDataMessage(typedData: Eip712TypedData): void {
  const undeclared = (): never => unsupported("The typed data shows fields its signature wouldn't cover.");
  if (Object.keys(typedData).some((member) => !TYPED_DATA_MEMBERS.has(member))) undeclared();
  const rawTypes: unknown = typedData.types;
  if (!rawTypes || typeof rawTypes !== "object" || Array.isArray(rawTypes)) undeclared();
  const types = rawTypes as Record<string, unknown>;
  const structFields = (typeName: string): unknown =>
    Object.prototype.hasOwnProperty.call(types, typeName) ? types[typeName] : undefined;
  for (const [typeName, fields] of Object.entries(types)) {
    if (!IDENTIFIER_RE.test(typeName) || !Array.isArray(fields)) undeclared();
    const names = new Set<string>();
    for (const field of fields as unknown[]) {
      const entry = field as { name?: unknown; type?: unknown } | null;
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).length !== 2) undeclared();
      const { name, type } = entry as { name: unknown; type: unknown };
      if (typeof name !== "string" || typeof type !== "string" || names.has(name)) undeclared();
      if (!IDENTIFIER_RE.test(name as string) || !FIELD_TYPE_RE.test(type as string)) undeclared();
      names.add(name as string);
    }
  }
  const check = (typeName: string, value: unknown, depth: number): void => {
    if (depth > 32) undeclared();
    const arrayless = typeName.replace(ARRAY_SUFFIX_RE, "");
    if (arrayless !== typeName) {
      if (!Array.isArray(value)) undeclared();
      for (const item of value as unknown[]) check(typeName.replace(/\[\d*\]$/, ""), item, depth + 1);
      return;
    }
    const fields = structFields(typeName);
    if (fields === undefined) {
      const accepts = scalarAccepts(typeName);
      if (!accepts || !accepts(value)) undeclared();
      return;
    }
    if (!Array.isArray(fields)) undeclared();
    if (!value || typeof value !== "object" || Array.isArray(value)) undeclared();
    const declared = new Map<string, string>();
    for (const field of fields as Array<{ name?: unknown; type?: unknown }>) {
      if (typeof field?.name === "string" && typeof field.type === "string") declared.set(field.name, field.type);
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const type = declared.get(key);
      if (type === undefined) undeclared();
      check(type as string, item, depth + 1);
    }
  };
  const primaryType = typedData.primaryType;
  if (typeof primaryType !== "string" || primaryType === "EIP712Domain" || !Array.isArray(structFields(primaryType))) {
    undeclared();
  }
  const reached = new Set<string>(["EIP712Domain"]);
  const reach = (typeName: string): void => {
    const base = typeName.replace(ARRAY_SUFFIX_RE, "");
    if (reached.has(base) || structFields(base) === undefined) return;
    reached.add(base);
    for (const field of structFields(base) as Array<{ type: string }>) reach(field.type);
  };
  reach(primaryType);
  if (Object.keys(types).some((typeName) => !reached.has(typeName))) undeclared();
  check(primaryType, typedData.message, 0);
}

export function inAppTypedData(data: unknown): { typedData: Eip712TypedData; chainId: number } {
  const typedData = parseTypedData(data);
  checkTypedDataDomain(typedData);
  checkTypedDataMessage(typedData);
  const raw = typedData.domain?.chainId;
  if (raw === undefined) return { typedData, chainId: 1 };
  const chainId = chainIdNumber(raw);
  if (chainId === null) unsupported("The typed data names a chain this account can't sign for.");
  return { typedData: { ...typedData, domain: { ...typedData.domain, chainId } }, chainId };
}

/**
 * The text a `personal_sign` request signs, for an account the page signs for: its card is the only review, and the
 * in-app wallet's API is handed a string, so only a message that is readable text, and exactly the bytes asked for, is
 * signed. Raw bytes, or text that would read as hex, are refused rather than risk signing something other than what was
 * shown.
 */
export function readableMessageText(param: unknown): string {
  const text = decodeSignatureMessage(param);
  if (text === null || /^0x/i.test(text) || isOpaqueSignatureMessage(text)) {
    unsupported("This account can only sign a message that is readable text.");
  }
  if (typeof param === "string" && /^0x/i.test(param) && toHex(new TextEncoder().encode(text)) !== param.toLowerCase()) {
    unsupported("This account can only sign a message that is readable text.");
  }
  return text;
}

async function signing(sign: () => Promise<string>): Promise<string> {
  try {
    return await sign();
  } catch {
    throw new WalletError("Your account couldn't sign this request. Try again, or sign in again on this site.");
  }
}

export type SignGuard = () => void;

export function inAppRequestProvider(
  account: string,
  signer: Pick<InAppSigner, "personalSign" | "signTypedData">,
  beforeSign: SignGuard = () => {},
): Eip1193Provider {
  const self = account.toLowerCase();
  return {
    async request({ method, params }) {
      const args = (params ?? []) as unknown[];
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [self];
        case "personal_sign": {
          const [message, from] = args;
          ownAccount(from, self);
          const text = readableMessageText(message);
          beforeSign();
          return signing(() => signer.personalSign(text));
        }
        case "eth_signTypedData_v4": {
          const [from, data] = args;
          ownAccount(from, self);
          const { typedData, chainId } = inAppTypedData(data);
          beforeSign();
          return signing(() => signer.signTypedData(typedData, chainId));
        }
        case "eth_signTypedData_v3":
          return unsupported("This account can't sign this kind of typed data. Update the app that asked for it.");
        case "eth_sendTransaction":
          return unsupported("This account can't send this transaction from here.");
        default:
          return unsupported(`This account does not support ${method}.`);
      }
    },
  };
}

/**
 * The social (Magic) account as the approval's wallet: Magic's own provider, for signatures only. Magic signs only while
 * its session is this account's: one it has ended, or one for another account (its marker is not tied to one), says so
 * rather than sign as someone else.
 */
export function magicRequestProvider(
  account: string,
  magic: { rpcProvider: Eip1193Provider; user: { isLoggedIn(): Promise<boolean> } },
  beforeSign: SignGuard = () => {},
): Eip1193Provider {
  const self = account.toLowerCase();
  return {
    async request({ method, params }) {
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [self];
        case "personal_sign":
        case "eth_signTypedData_v3":
        case "eth_signTypedData_v4": {
          const args = (params ?? []) as unknown[];
          ownAccount(method === "personal_sign" ? args[1] : args[0], self);
          if (method === "personal_sign") readableMessageText(args[0]);
          else {
            const typedData = parseTypedData(args[1]);
            checkTypedDataDomain(typedData);
            checkTypedDataMessage(typedData);
          }
          await requireMagicAccount(magic, self);
          beforeSign();
          return magic.rpcProvider.request({ method, params });
        }
        case "eth_sendTransaction":
          return unsupported("This account can't send this transaction from here.");
        default:
          return unsupported(`This account does not support ${method}.`);
      }
    },
  };
}

export const WALLETCONNECT_METHODS: ReadonlySet<string> = new Set(["personal_sign", "eth_signTypedData_v3", "eth_signTypedData_v4"]);

const WALLETCONNECT_CHAINS: ReadonlySet<number> = new Set([1, 137, 11155111, 80002]);

/**
 * The chain a WalletConnect approval pairs and sends on: the reviewed typed data's domain chain, which a wallet checks
 * the session's chain against (EIP-712's domainSeparator), or Ethereum mainnet for a message, or for typed data whose
 * domain names no chain. Null for a chain the pairing isn't made on, or typed data that can't be read: refused before
 * any pairing code is shown.
 */
export function walletConnectChainFor(method: string, params: unknown[]): number | null {
  if (method === "personal_sign") return 1;
  let typedData: unknown = params[1];
  if (typeof typedData === "string") {
    try {
      typedData = JSON.parse(typedData);
    } catch {
      return null;
    }
  }
  if (!typedData || typeof typedData !== "object") return null;
  const domain = (typedData as { domain?: unknown }).domain;
  const raw = domain && typeof domain === "object" ? (domain as { chainId?: unknown }).chainId : undefined;
  if (raw === undefined) return 1;
  const chainId = chainIdNumber(raw);
  return chainId !== null && WALLETCONNECT_CHAINS.has(chainId) ? chainId : null;
}

/**
 * The chain a phone wallet's approval pairs on and is asked on, so the wallet's own check of the typed data's domain
 * holds: a relayed call's MetaTransaction on the relay's chain; a credits purchase on the chain it was validated for,
 * which its typed data names only in its domain's salt; any other signature as walletConnectChainFor reads it. Null for
 * what a phone wallet can't sign from here (a plain transaction), or for a chain it isn't paired on.
 */
export function walletConnectApprovalChain(approval: {
  method: string;
  params: unknown[];
  relayedChainId: number | null;
  purchaseChainId: number | null;
}): number | null {
  if (approval.relayedChainId !== null) return approval.relayedChainId;
  if (approval.purchaseChainId !== null) return approval.purchaseChainId;
  return WALLETCONNECT_METHODS.has(approval.method) ? walletConnectChainFor(approval.method, approval.params) : null;
}

export function isWalletConnectMethod(loginMethod: string): boolean {
  return ["walletconnect", "wallet-connect", "wallet_connect"].includes(loginMethod.toLowerCase());
}

export function pairsPhoneWallet(facts: {
  offered: boolean;
  loginMethod: string;
  browserWallet: boolean;
  relayed: boolean;
  method: string | null;
}): boolean {
  const { offered, loginMethod, browserWallet, relayed, method } = facts;
  return (
    offered &&
    (isWalletConnectMethod(loginMethod) || !browserWallet) &&
    (relayed || method === null || WALLETCONNECT_METHODS.has(method) || !browserWallet)
  );
}

/**
 * A phone wallet's answer that wasn't signed by the account it paired as, or isn't a signature at all. Anyone who scans
 * the pairing code can pair a wallet that claims the request's account, so an answer is used only once the account it
 * recovers to is that one. Nothing is told for it: the request stays open.
 */
export class SignedByAnotherAccount extends Error {
  constructor() {
    super(
      "The phone wallet's answer wasn't signed by this request's account, so it wasn't used and nothing was sent. The request is still open: approve it again with that account.",
    );
  }
}

/**
 * A phone wallet's answer that isn't a signature: a refusal, or an error. Whoever scans the pairing code can pair as the
 * request's account, so nothing a wallet answers without a signature can be tied to that account: it ends nothing, and
 * the request stays open. `walletError` is the wallet's own error, a session timeout included.
 */
export class PhoneWalletDidNotSign extends Error {
  constructor(readonly walletError: unknown) {
    super("The phone wallet didn't sign the request.");
  }
}

const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;

function verifiableTypedData(data: unknown): Eip712TypedData | null {
  try {
    return inAppTypedData(data).typedData;
  } catch {
    return null;
  }
}

export function walletConnectVerifiable(method: string, params: unknown[]): boolean {
  if (method === "personal_sign") return typeof params[0] === "string";
  return verifiableTypedData(params[1]) !== null;
}

async function recoveredSigner(method: string, args: unknown[], signature: unknown): Promise<string | null> {
  if (typeof signature !== "string" || !SIGNATURE_RE.test(signature)) return null;
  try {
    if (method === "personal_sign") {
      const message = args[0];
      if (typeof message !== "string") return null;
      return await recoverMessageAddress({ message: isHex(message) ? { raw: message } : message, signature: signature as Hex });
    }
    const typedData = verifiableTypedData(args[1]);
    if (!typedData) return null;
    const { domain, types, primaryType, message } = typedData;
    return await recoverTypedDataAddress({
      domain,
      types,
      primaryType,
      message,
      signature: signature as Hex,
    } as Parameters<typeof recoverTypedDataAddress>[0]);
  } catch {
    return null;
  }
}

export function walletConnectRequestProvider(
  account: string,
  send: (method: string, params: unknown[]) => Promise<unknown>,
  beforeSign: SignGuard = () => {},
): Eip1193Provider {
  const self = account.toLowerCase();
  return {
    async request({ method, params }) {
      const args = (params ?? []) as unknown[];
      switch (method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [self];
        case "personal_sign":
        case "eth_signTypedData_v3":
        case "eth_signTypedData_v4": {
          ownAccount(method === "personal_sign" ? args[1] : args[0], self);
          beforeSign();
          let signature: unknown;
          try {
            signature = await send(method, args);
          } catch (err) {
            throw new PhoneWalletDidNotSign(err);
          }
          if ((await recoveredSigner(method, args, signature))?.toLowerCase() !== self) throw new SignedByAnotherAccount();
          return signature;
        }
        case "eth_sendTransaction":
          return unsupported("This account can't send this transaction from here.");
        default:
          return unsupported(`This account does not support ${method}.`);
      }
    },
  };
}

export function failureCode(err: unknown): number {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "number" && Number.isSafeInteger(code) ? code : 999;
}
