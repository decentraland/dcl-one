import { createMetaTransactionRelay } from "@shop/checkout/chain/metatx";
import { inTurn, revisionNow } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { relayerUrl } from "./config";

export const { relayMetaTransaction } = createMetaTransactionRelay(relayerUrl, (url, request) => fetch(url, request), { inTurn, revisionNow });
