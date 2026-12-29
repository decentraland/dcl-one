// Every use case of the catalogue, in its order.
import type { Scenario } from "./scenarios.mts";
import { CART_AND_CREDITS } from "./cases-cart.mts";
import { BUY_NEW } from "./cases-new.mts";
import { CREATOR_AND_BELL } from "./cases-creator.mts";
import { LOOKING } from "./cases-browse.mts";
import { ON_ETHEREUM } from "./cases-ethereum.mts";
import { TRADES } from "./cases-trade.mts";
import { CANNOT_SIGN } from "./cases-wallet.mts";

export const CASES: readonly Scenario[] = [...BUY_NEW, ...CART_AND_CREDITS, ...TRADES, ...CREATOR_AND_BELL, ...ON_ETHEREUM, ...LOOKING, ...CANNOT_SIGN];
