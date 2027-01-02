// UC-30c takes two paid runs, a day apart: an email account rents its LAND out to B, and then claims it back.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { erc20Abi, erc721Abi, formatEther, parseAbi, parseEther, parseEventLogs, zeroAddress, type Hex } from "viem";
import { SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import { CLAIM, RENT, claimSelection, claims, emailBudget, loginKey, paidId, payableEmail, quoteFits } from "./email-budget.mts";
import type { ChainClient } from "./funding.mts";
import { SEPOLIA } from "./places.mts";
import type { Context, Scenario } from "./scenarios.mts";
import type { TestnetWallet } from "./wallet.mts";

const abi = parseAbi([
  "function getFee() view returns (uint256)", "function getFeeCollector() view returns (address)",
  "function getRental(address, uint256) view returns (address lessor, address tenant, uint256 endDate)",
  "function updateOperator(uint256) view returns (address)",
]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** UC-30c as the run that `phase` names. Each of the two has its own attempt and its own budget. */
export function paidPhase(s: Scenario, phase?: string): Scenario {
  return s.id === "UC-30c" && (phase === "rent" || phase === "claim") ? { ...s, paidAs: phase === "rent" ? RENT : CLAIM } : s;
}

/** What the claim has to know of the rent, kept beside its attempt. */
export type Rent = { id: string; land: string; lessor: string; hash?: string; end?: string };
/** `login`: whose inbox it was, as `loginKey` names it. */
export type RentRecord = Rent & { login: string };
const file = (dir: string) => join(dir, RENT + ".json");
export function keepRent(record: RentRecord, dir = claims()) {
  try {
    const next = file(dir) + ".new";
    const open = openSync(next, "w", 0o600);
    try { writeFileSync(open, JSON.stringify(record)); fsyncSync(open); } finally { closeSync(open); }
    renameSync(next, file(dir));
  } catch { throw new Error("email-rent-record"); }
}
/** Keeps the rent of the account that signs in with `login`. */
export const rentKeeper = (login: string, dir?: string) => (rent: Rent) => keepRent({ ...rent, login: loginKey(login) }, dir);
export function rentRecord(dir = claims()): RentRecord {
  let value: Partial<RentRecord> | undefined;
  try {
    readFileSync(join(dir, RENT));
    value = JSON.parse(readFileSync(file(dir), "utf8"));
  } catch { throw new Error("email-rent-record"); }
  if (!value || !/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.id ?? "") || !/^[1-9]\d*$/.test(value.land ?? "") || !/^0x[0-9a-f]{40}$/i.test(value.lessor ?? "") || !/^[0-9a-f]{64}$/.test(value.login ?? ""))
    throw new Error("email-rent-record");
  return value as RentRecord;
}

type Listed = { id: string; status: string; lessor: string | null; tenant: string | null } | null | undefined;
/** Before the claim takes its only attempt: the recorded rental has ended on chain, and is the one that the Shop shows as rented. */
export async function readyToClaim(record: RentRecord, land: string | undefined, tenant: string, chain: ChainClient, shown: () => Promise<Listed>) {
  if (record.land !== land) throw new Error("email-rent-land");
  const { number: blockNumber, timestamp } = await chain.getBlock({ blockTag: "latest" });
  const id = BigInt(land);
  const [holder, [lessor, renter, end], row] = await Promise.all([
    chain.readContract({ address: SEPOLIA_LAND, abi: erc721Abi, functionName: "ownerOf", args: [id], blockNumber }),
    chain.readContract({ address: SEPOLIA_RENTALS, abi, functionName: "getRental", args: [SEPOLIA_LAND, id], blockNumber }),
    shown(),
  ]);
  if (!same(holder, SEPOLIA_RENTALS) || !same(lessor, record.lessor) || !same(renter, tenant) || (record.end && record.end !== String(end))) throw new Error("email-rent-other");
  if (!end || timestamp <= end) throw new Error("email-rent-running");
  if (!row || row.id !== record.id || row.status !== "executed" || !same(row.lessor ?? "", record.lessor) || !same(row.tenant ?? "", tenant))
    throw new Error("email-rent-unlisted");
  return record;
}

/** Takes the only attempt of a paid email case. Everything that could still refuse the run comes first, and leaves it unclaimed. */
export async function takesAttempt(selected: Scenario[], names: string[], login: string | undefined, { single, batch, chain, land, tenant, shown, dir }: {
  single: string | undefined; batch: string | undefined; chain: ChainClient; land: string | undefined; tenant: () => string; shown: () => Promise<Listed>; dir?: string }) {
  const id = selected.length === 1 ? paidId(selected[0]!) : "";
  let claiming: string | undefined;
  if (id === CLAIM) {
    const record = rentRecord(dir);
    if (!login || record.login !== loginKey(login)) throw new Error("email-rent-login");
    claiming = (await readyToClaim(record, land, tenant(), chain, shown)).id;
  }
  if (payableEmail(id)) await quoteFits(id, chain, emailBudget(selected, names, single, batch)!);
  return { claiming, payment: claimSelection(selected, names, login, single, batch, dir) };
}

/** What B has done about the rent, from its wallet's own counts: a call that was asked for may never have been sent. */
export function rentalRun(listing?: string) {
  let wallet: Pick<TestnetWallet, "sent" | "submissions" | "lost"> | undefined;
  let at: number | undefined;
  let before = 0;
  const submitted = () => at !== undefined && wallet!.submissions > at;
  return {
    /** The rental that the claim is about. */
    listing, submitted,
    tenant: undefined as Hex | undefined,
    watch(tenant: TestnetWallet) { wallet = tenant; this.tenant = tenant.address; },
    /** B's wallet is being asked to rent. Nothing it sent before counts. */
    asked() { if (!submitted()) { at = wallet!.submissions; before = wallet!.sent.length; } },
    hash: () => submitted() && !wallet!.lost ? wallet!.sent[before] : undefined,
    /** Whether B has the LAND, or may have it: not if its rent was never sent, if the node refused it, or if it reverted.
     * `read` waits for the receipt, as a node may be behind, and gives up in the end. */
    async stands(read: (hash: Hex) => Promise<{ status: string } | undefined>) {
      if (!submitted() || (!wallet!.lost && wallet!.sent.length === before)) return false;
      const hash = this.hash();
      const receipt = hash && await read(hash);
      return receipt?.status !== "reverted";
    },
  };
}
export type RentalRun = ReturnType<typeof rentalRun>;

/** B only approves and pays while the listing of this run is open, and once its ID is kept: the claim needs it. */
export async function stillForRent(rental: NonNullable<Context["rental"]>, land: string, lessor: string) {
  const listing = rental.listing();
  if (!listing?.id) throw new Error("the Shop gave no ID for the listing, and the claim needs it");
  const now = await listing.state();
  if (now !== "open") throw new Error(now === "rented" ? "somebody else rented the LAND first" : `the listing is ${now}`);
  rental.keep({ id: listing.id, land, lessor });
}

/** B rented exactly this LAND for a day, for 1 MANA, in this transaction. All of it is read at the block of its receipt. */
export async function dayRented(chain: ChainClient, { hash, lessor, tenant, land }: { hash: Hex; lessor: string; tenant: Hex; land: string }) {
  const receipt = await chain.getTransactionReceipt({ hash });
  if (receipt.status !== "success" || !same(receipt.from, tenant) || !same(receipt.to ?? "", SEPOLIA_RENTALS)) throw new Error("email-rent-failed");
  const { blockNumber } = receipt;
  const id = BigInt(land);
  const rentals = { address: SEPOLIA_RENTALS, abi, blockNumber } as const;
  const [{ timestamp }, holder, operator, [owner, renter, end], fee, collector, left] = await Promise.all([
    chain.getBlock({ blockNumber }),
    chain.readContract({ address: SEPOLIA_LAND, abi: erc721Abi, functionName: "ownerOf", args: [id], blockNumber }),
    chain.readContract({ address: SEPOLIA_LAND, abi, functionName: "updateOperator", args: [id], blockNumber }),
    chain.readContract({ ...rentals, functionName: "getRental", args: [SEPOLIA_LAND, id] }),
    chain.readContract({ ...rentals, functionName: "getFee" }),
    chain.readContract({ ...rentals, functionName: "getFeeCollector" }),
    chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [tenant, SEPOLIA_RENTALS], blockNumber }),
  ]);
  if (!same(holder, SEPOLIA_RENTALS) || !same(owner, lessor) || !same(renter, tenant) || !same(operator, tenant)) throw new Error("email-rent-other");
  if (end !== timestamp + 86_400n) throw new Error("email-rent-end");
  const price = parseEther("1");
  const cut = price * fee / 1_000_000n;
  const paid = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs.filter(l => same(l.address, SEPOLIA.mana)) })
    .map(({ args }) => [args.from, args.to, args.value].join().toLowerCase()).sort().join(" ");
  if (paid !== [[tenant, lessor, price - cut], [tenant, collector, cut]].map(t => t.join().toLowerCase()).sort().join(" ")) throw new Error("email-rent-paid");
  if (left !== 0n) throw new Error("email-rent-allowance");
  return end;
}

/** After the claim the LAND is the account's again, and nobody else may edit it. */
export async function claimedBack(chain: ChainClient, land: string, lessor: string) {
  const { number: blockNumber } = await chain.getBlock({ blockTag: "latest" });
  const id = BigInt(land);
  const [holder, operator] = await Promise.all([
    chain.readContract({ address: SEPOLIA_LAND, abi: erc721Abi, functionName: "ownerOf", args: [id], blockNumber }),
    chain.readContract({ address: SEPOLIA_LAND, abi, functionName: "updateOperator", args: [id], blockNumber }),
  ]);
  return same(holder, lessor) && operator === zeroAddress;
}

const TENANT = 7_100_000_000_000_000n;
/** B pays its own gas in the rent, on top of the account's. Returns the gas, whoever pays it, past which the run starts no further step. */
export function paidByTenant(s: Scenario, gas: boolean, maxGas: number, run: RentalRun | undefined, tenant: TestnetWallet) {
  if (!gas || paidId(s) !== RENT) return maxGas;
  run!.watch(tenant);
  tenant.reserveGas = tenantGas(SEPOLIA.chain.id);
  return maxGas + Number(formatEther(TENANT));
}

/** B's gas in the rent, apart from the account's: its approval and its rent, each once and each with its own limit. */
export function tenantGas(chainId: number, most = TENANT): NonNullable<TestnetWallet["reserveGas"]> {
  let spent = 0n, times = 0;
  return (chain, gas, price) => {
    spent += gas * price;
    if (chain !== chainId || ++times > 2 || price > 4_000_000_000n || gas > (times === 1 ? 150_000n : 1_600_000n) || spent > most) throw new Error("B's gas is over its limit for the rent");
  };
}
