import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const pins = {
  amoy: { chain: 80002, block: 56744096, hash: "0xf0712cfb1323737839b1c362d1cf9ada932a54820e45087413e153f439ad8ed2" },
  sepolia: { chain: 11155111, block: 12437975, hash: "0xf485581e6f9f3c8dcad955936a22e89d065120ca4537c4d8517ca71b0d13faab" },
} as const;
export type Network = keyof typeof pins;
export type Read = { method: string; params: unknown[] };
export const hex = (n: number) => "0x" + n.toString(16);
// The index reads the timestamp immediately before each projection starts.
export const anchors: Record<Network, Record<string, string>> = {
  amoy: {
    [hex(12490078)]: "0x56763bece4d50788cc869dfc393ac10ab8b775ebdf92611d8f0e8a5eb61de60c",
    [hex(5706655)]: "0x7fad3dbd661d12551bfc52ebf0e72cf52956b7555aa5ee58c4c234e02259a9e2",
    [hex(5763248)]: "0x085e7b3d65bb20b96a8d257ca2895a2cbeb72e869e90b103b341f902b7c176e6",
  },
  sepolia: {
    [hex(3831218)]: "0x9ed3857d47e1100b3e5714cd035f1d2c679069c29d2bfc05093ace4ee333c2b1",
    [hex(3831253)]: "0xb1030d394b1596c5e3a3eb6bd201e9e24a15fb0f4049e7da624e4fd91b99d803",
    [hex(6770055)]: "0x1b53aeeeb2d86add4d65515576408e41567342b43a04c4704904e49b352a05c7",
  },
};
export const digest = (data: string) => createHash("sha256").update(data).digest("hex");

export function cacheFolder(path: string) {
  const full = resolve(path);
  const parent = realpathSync(dirname(full));
  const folder = join(parent, basename(full));
  if (existsSync(folder)) {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw Error("Unsafe cache directory");
  }
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) throw Error("Keep the cache outside the checkout");
    if (dirname(dir) === dir) break;
  }
  return folder;
}

export function header(net: Network): Read {
  return { method: "eth_getBlockByNumber", params: [hex(pins[net].block), false] };
}

const quantity = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/;
const word = /^0x[0-9a-f]{64}$/;
export function validate(net: Network, r: Read) {
  const { method, params: p } = r;
  const height = hex(pins[net].block);
  if (!Array.isArray(p) || typeof method !== "string" || Object.keys(r).length !== 2) throw Error("Invalid read");
  if (method === "eth_chainId" && !p.length) return;
  if (method === "eth_getBlockByNumber" && p.length === 2 && p[0] === height && typeof p[1] === "boolean") return;
  if (method === "eth_getBlockByNumber" && p.length === 2 && p[1] === false &&
      typeof p[0] === "string" && Object.hasOwn(anchors[net], p[0])) return;
  if (typeof p[0] === "string" && /^0x[0-9a-f]{40}$/i.test(p[0]) && p.at(-1) === height) {
    if (["eth_getCode", "eth_getBalance", "eth_getTransactionCount"].includes(method) && p.length === 2) return;
    if (method === "eth_getStorageAt" && p.length === 3 && typeof p[1] === "string" && (quantity.test(p[1]) || word.test(p[1]))) return;
  }
  throw Error("Read outside the pinned block or method list");
}

const fields = new Set([
  "number", "hash", "parentHash", "nonce", "sha3Uncles", "logsBloom", "transactionsRoot", "stateRoot",
  "receiptsRoot", "miner", "difficulty", "totalDifficulty", "extraData", "size", "gasLimit", "gasUsed",
  "timestamp", "mixHash", "baseFeePerGas", "withdrawalsRoot", "blobGasUsed", "excessBlobGas",
  "parentBeaconBlockRoot", "requestsHash",
]);

function blockField([key, value]: [string, unknown]) {
  if (key === "blockAccessListHash") return typeof value === "string" && word.test(value);
  if (key === "slotNumber") return typeof value === "string" && quantity.test(value);
  if (key === "transactions" || key === "uncles")
    return Array.isArray(value) && value.every(x => typeof x === "string" && word.test(x));
  if (key === "withdrawals") return Array.isArray(value) && value.every(w =>
    w && Object.keys(w).length === 4 && typeof w.address === "string" && /^0x[\da-f]{40}$/i.test(w.address) &&
    [w.amount, w.index, w.validatorIndex].every(v => typeof v === "string" && quantity.test(v)));
  return fields.has(key) && (value === null || (typeof value === "string" && /^0x[\da-f]*$/i.test(value)));
}

const txFields = new Set(("type chainId nonce gas maxFeePerGas maxPriorityFeePerGas to value input r s yParity v hash " +
  "blockHash blockNumber transactionIndex from gasPrice blockTimestamp maxFeePerBlobGas").split(" "));

function transactions(rows: unknown, pin: typeof pins[Network]) {
  return Array.isArray(rows) && rows.every((tx, i) => tx?.blockHash === pin.hash && tx.blockNumber === hex(pin.block) &&
    tx.transactionIndex === hex(i) && typeof tx.hash === "string" && word.test(tx.hash) &&
    Object.entries(tx).every(([k, v]) => {
      if (k === "accessList") return Array.isArray(v) && !v.length;
      if (k === "blobVersionedHashes") return Array.isArray(v) && v.every(h => typeof h === "string" && word.test(h));
      return txFields.has(k) && ((k === "to" && v === null) || (typeof v === "string" && /^0x[\da-f]*$/i.test(v)));
    }));
}

export function checked(net: Network, r: Read, result: unknown) {
  validate(net, r);
  const pin = pins[net];
  if (r.method === "eth_getBlockByNumber") {
    const block = result as Record<string, unknown>;
    const hash = anchors[net][String(r.params[0])] ?? pin.hash;
    if (block?.hash === hash && block.number === r.params[0] &&
        (!r.params[1] || transactions(block.transactions, pin)) &&
        Object.entries(block).every(entry => (entry[0] === "transactions" && r.params[1]) || blockField(entry))) return;
  } else if (typeof result === "string") {
    if (r.method === "eth_chainId" ? result === hex(pin.chain) :
        r.method === "eth_getStorageAt" ? word.test(result) :
        r.method === "eth_getCode" ? /^0x(?:[\da-f]{2})*$/i.test(result) : quantity.test(result)) return;
  }
  throw Error("Unexpected pinned RPC result");
}

export function matchBlock(summary: unknown, full: unknown) {
  const hashes = (summary as { transactions: unknown }).transactions;
  const rows = (full as { transactions: { hash: string }[] }).transactions;
  if (!Array.isArray(hashes) || hashes.length !== rows.length || rows.some((row, i) => row.hash !== hashes[i]))
    throw Error("Pinned transaction list mismatch");
}

export function openCache(path: string, net: Network) {
  const file = join(cacheFolder(path), net + ".json");
  if (!lstatSync(file).isFile()) throw Error("Invalid cache file");
  const { rows, checksum } = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(rows) || digest(JSON.stringify(rows)) !== checksum) throw Error("Cache checksum mismatch");
  const map = new Map<string, unknown>();
  for (const [r, result] of rows) {
    checked(net, r, result);
    const key = JSON.stringify([r.method, r.params]);
    if (map.has(key)) throw Error("Duplicate pinned read");
    map.set(key, result);
  }
  const lookup = (r: Read) => {
    validate(net, r);
    const value = map.get(JSON.stringify([r.method, r.params]));
    if (value === undefined) throw Error("Missing pinned read");
    return value;
  };
  lookup({ method: "eth_chainId", params: [] });
  const block = lookup(header(net));
  const full = map.get(JSON.stringify(["eth_getBlockByNumber", [hex(pins[net].block), true]]));
  if (full) matchBlock(block, full);
  return lookup;
}

export function isPinnedHash(net: Network, tag: unknown) {
  return tag !== null && typeof tag === "object" && "blockHash" in tag && tag.blockHash === pins[net].hash &&
    Object.keys(tag).every(k => k === "blockHash" || k === "requireCanonical") &&
    (!("requireCanonical" in tag) || typeof tag.requireCanonical === "boolean");
}

// The upstream visible to a fork ends at the pin. A miss cannot reach a network transport.
export function replay(path: string, net: Network) {
  const read = openCache(path, net);
  const pin = pins[net];
  return (method: string, params: unknown[]): unknown => {
    const height = hex(pin.block);
    if (!params.length && method === "eth_blockNumber") return height;
    if (!params.length && method === "net_version") return String(pin.chain);
    if (method === "eth_getBlockByHash" && params.length === 2 && params[0] === pin.hash && params[1] === false)
      return read(header(net));
    const args = [...params];
    const index = method === "eth_getBlockByNumber" ? 0 : args.length - 1;
    const tag = args[index];
    if (tag === "latest" || tag === "safe" || tag === "finalized" || isPinnedHash(net, tag)) args[index] = height;
    return read({ method, params: args });
  };
}
