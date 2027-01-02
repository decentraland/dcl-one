// Which use cases a command line picks: by the flow of the Shop that they are about, by how much of it they go through, by
// testnet and by account.
import { AMOY, type Place } from "./places.mts";
import type { Scenario } from "./scenarios.mts";

/** The Shop's flows, each with its use cases, whole or by variant. One can be of two flows. */
export const FLOWS = {
  browse: "UC-35 UC-36 UC-37 UC-38 UC-39 UC-40 UC-41",
  buy: "UC-01 UC-02 UC-03 UC-04 UC-05 UC-06 UC-11 UC-12 UC-25 UC-43b UC-43f UC-43j UC-44f",
  cart: "UC-07 UC-08 UC-35e",
  credits: "UC-02 UC-03 UC-04 UC-07e UC-07f UC-08f UC-08g UC-09 UC-10 UC-22c UC-32b UC-32c UC-42",
  sell: "UC-13 UC-14 UC-15 UC-26 UC-33a UC-33e UC-43c UC-43g UC-44b UC-44g UC-45a UC-45b UC-45c UC-45e UC-45g UC-45h UC-45j",
  offers: "UC-16 UC-17 UC-18 UC-19 UC-27 UC-43a UC-43d UC-43g UC-43h UC-44a UC-44c UC-44f UC-45d UC-45f UC-45g UC-45i UC-45k",
  transfer: "UC-20 UC-31 UC-33c UC-33d UC-43e UC-43i UC-44e UC-44g",
  rent: "UC-28 UC-29 UC-30 UC-44d UC-44g UC-44h",
  names: "UC-32 UC-33",
  permissions: "UC-21",
  creator: "UC-22 UC-23 UC-24",
  notifications: "UC-34",
  world: "IW-01 IW-02 IW-03 IW-04 IW-05 IW-06 IW-07 IW-11 IW-12 IW-16 IW-19 IW-20 IW-21 IW-22",
} as const;

/** How much each level goes through. Every level has the ones before it too, and `full` is all of them. */
export const TIERS = ["smoke", "happy", "critical", "full"] as const;
type Tier = (typeof TIERS)[number];
const ADDS: Record<Exclude<Tier, "full">, string> = {
  // A few that prove that the site works from end to end.
  smoke: "UC-01a UC-01h UC-11b UC-18a UC-20a UC-25a UC-34a UC-35a IW-01",
  // The main path of each flow, for each account that has it.
  happy: `IW-02 IW-03 IW-04 IW-05 IW-11 IW-12 IW-16 IW-19 IW-21 IW-22 UC-01i UC-02a UC-02b UC-03a UC-04b UC-04e UC-07b UC-07e UC-07h UC-07m UC-09b UC-09c UC-09f UC-10a UC-11g UC-13a UC-13f UC-14a UC-14c
    UC-15a UC-15c UC-16a UC-16h UC-17a UC-17c UC-18c UC-20e UC-21a UC-21f UC-21g UC-21h UC-22a UC-22c UC-22d UC-23a UC-23b UC-24a UC-24b
    UC-25b UC-25j UC-26a UC-26b UC-26c UC-26d UC-27a UC-27b UC-27c UC-27d UC-28a UC-28b UC-28c UC-28d UC-29a UC-29f UC-30a UC-30c
    UC-31a UC-31c UC-32a UC-32b UC-32g UC-33a UC-33c UC-33d UC-35b UC-35e UC-36a UC-36c UC-37a UC-39a UC-40a UC-41a UC-42a`,
  // The rest of what moves money or permissions, and the main ways in which that goes wrong.
  critical: `UC-01p UC-01q UC-02i UC-07o IW-06 IW-07 IW-20 UC-12g UC-12h UC-12i UC-12j UC-12k UC-12l UC-12m UC-12n UC-12o UC-12p UC-12q UC-12r UC-12s UC-12t UC-12u UC-12v UC-12w UC-12x UC-12y UC-12z
    UC-25n UC-25o UC-25p UC-25q UC-25r UC-25s
    UC-11k UC-11l UC-11m UC-11n UC-15e UC-15f UC-17d UC-17e UC-18f UC-18g UC-18h UC-18i UC-18j UC-20h UC-20i UC-20j UC-21i UC-23d
    UC-11q UC-11r UC-13h UC-15h UC-15i UC-15j UC-16l UC-17g UC-20v UC-20w UC-20x UC-20y UC-20z
    UC-11o UC-11p UC-15g UC-16j UC-17f UC-18l UC-18m UC-18n UC-20k UC-20l UC-20m UC-20n UC-20o UC-20p UC-20q UC-21j UC-20r UC-20s UC-20t UC-20u UC-16k
    UC-01b UC-01c UC-01d UC-01e UC-01f UC-01g UC-01j UC-02d UC-02e UC-02f UC-03b UC-04c UC-04d UC-05d UC-05f UC-06a UC-06b UC-06c UC-07a
    UC-07d UC-07f UC-07g UC-08a UC-08b UC-08c UC-09d UC-09e UC-11a UC-11c UC-11e UC-11f UC-12a UC-12c UC-12d UC-12e UC-12f UC-13b UC-13d UC-13e
    UC-14b UC-15b UC-16b UC-16d UC-16e UC-17b UC-18b UC-19a UC-19b UC-19c UC-19d UC-19e UC-20b UC-20c UC-20d UC-21c UC-21d
    UC-25c UC-25d UC-25e UC-25f UC-25g UC-25k UC-29b UC-29c UC-29e UC-30b UC-31b UC-32c UC-33b UC-35c UC-35d UC-36b UC-37c UC-38a UC-39b UC-41b UC-41c UC-42b
    UC-07j UC-07k UC-07l UC-08f UC-08g UC-08h UC-14d UC-20g UC-02h UC-09h UC-16i UC-09g UC-10b UC-11i UC-15d UC-18d UC-18e UC-22e UC-25l UC-25m UC-26e UC-27e UC-33e UC-33f UC-29g UC-29h UC-30d UC-43 UC-44 UC-45`,
};
const ids = (list: string) => list.trim().split(/\s+/);
const isIn = (list: string, id: string) => ids(list).some((x) => x === id || x === id.replace(/[a-z]$/, ""));

export const ACCOUNTS = ["wallet", "email", "social", "signed-out"] as const;
type Account = (typeof ACCOUNTS)[number];
type Flow = keyof typeof FLOWS;
type Case = Pick<Scenario, "id" | "title" | "signedOut" | "on" | "email">;

export const flowsOf = ({ id }: Pick<Scenario, "id">): Flow[] => (Object.keys(FLOWS) as Flow[]).filter((f) => isIn(FLOWS[f], id));
/** The first level that has it. */
export const tierOf = ({ id }: Pick<Scenario, "id">): Tier => TIERS.find((t) => t === "full" || isIn(ADDS[t], id))!;
/** Whose purchase, sale or offer it is about. */
export const accountOf = ({ title, signedOut, email }: Case): Account => (email || /an email account/.test(title) ? "email" : /a social account/.test(title) ? "social" : signedOut?.length ? "signed-out" : "wallet");
export const networkOf = ({ on = AMOY }: Case): Lowercase<Place["name"]> => on.name.toLowerCase() as Lowercase<Place["name"]>;

/** What a command line picks by. Several values of one mean any of them. */
export type Picks = { flow?: string[]; tier?: string[]; network?: string[]; account?: string[] };
const VALUES: Record<keyof Picks, readonly string[]> = { flow: Object.keys(FLOWS), tier: TIERS, network: ["amoy", "sepolia"], account: ACCOUNTS };

/** Takes `--flow sell,offers`, or `--flow=sell,offers`, and the like out of a command line. */
export function picksIn(args: string[]): { picks: Picks; rest: string[] } {
  const picks: Picks = {};
  const rest: string[] = [];
  for (let n = 0; n < args.length; n++) {
    const [, name, value] = /^--(flow|tier|network|account)(?:=(.*))?$/.exec(args[n]!) ?? [];
    if (!name) {
      rest.push(args[n]!);
      continue;
    }
    const key = name as keyof Picks;
    const asked = (value ?? args[++n] ?? "").split(",");
    const wrong = asked.filter((v) => !VALUES[key].includes(v));
    if (wrong.length) throw new Error(`--${name} takes ${VALUES[key].join(", ")}${wrong[0] ? `, and not ${wrong[0]}` : ""}`);
    if (picks[key]) throw new Error(`--${name} comes once: separate its values with commas`);
    picks[key] = asked;
  }
  return { picks, rest };
}

export function pickedBy({ flow, tier, network, account }: Picks): (s: Case) => boolean {
  const upTo = tier && Math.max(...tier.map((t) => TIERS.indexOf(t as Tier)));
  return (s) =>
    (!flow || flowsOf(s).some((f) => flow.includes(f))) &&
    (upTo === undefined || TIERS.indexOf(tierOf(s)) <= upTo) &&
    (!network || network.includes(networkOf(s))) &&
    (!account || account.includes(accountOf(s)));
}
/** Every id that the lists above name, for a check that none is misspelled. */
export const named = { flows: Object.values(FLOWS).flatMap(ids), tiers: Object.values(ADDS).flatMap(ids) };
