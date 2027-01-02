function step<A extends string>(actor: "a" | "b", action: A, cap: bigint, packed = false) {
  return Object.freeze({ actor, action, cap, packed });
}

const purchase = Object.freeze([step("b", "store", 130_000n), step("b", "buy", 460_000n)]);
const resale = Object.freeze([step("a", "listing", 0n), step("b", "resale", 450_000n, true)]);
const bid = Object.freeze([step("b", "offer", 0n), step("a", "accept", 450_000n, true)]);

export function planFor(id: string) {
  switch (id) {
    case "--prove-relay":
    case "UC-01a":
    case "UC-01i": return purchase;
    case "UC-11b": return resale;
    case "UC-18a": return bid;
    default: throw Error("Unknown local payment plan");
  }
}

export function storeStep(index: number) {
  const planned = purchase[index];
  if (!planned || planned.actor !== "b") throw Error("Unexpected Store step");
  return planned;
}
