// The cache keys of My items › LAND. What an account does with a LAND changes these lists from other screens.

type Keyed = { queryKey: readonly unknown[] };

/** The LAND `account` owns, or the LAND it rents; both when no list is named. */
export function myLandKey(account: string, list?: "owned" | "rented"): readonly string[] {
  const both = ["private", account.toLowerCase(), "shop", "my-land"];
  return list ? [...both, list] : both;
}

/** Whether a query is one of these lists, of any account. */
export const isMyLand = ({ queryKey }: Keyed): boolean => queryKey[0] === "private" && queryKey[2] === "shop" && queryKey[3] === "my-land";
