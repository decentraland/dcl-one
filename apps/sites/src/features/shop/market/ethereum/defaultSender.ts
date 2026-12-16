// The in-app wallet's sender as the site runs it: this build's Ethereum chain, the browser's records and Web Locks, the
// thirdweb signer and the capability read at each step. Loaded only when a purchase sends (`shop-wallet.ts`).
import { landChainId } from "@/data/lib/shop/land-chain";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { ethereumByEmailNow } from "./capability";
import { webSendLock } from "./lock";
import { localRecordStore } from "./records";
import { createEthereumSender } from "./sender";
import { thirdwebSigner } from "./thirdweb";

export const defaultEthereumSend = createEthereumSender({
  buildChainId: () => landChainId() as EthereumChainId,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lock: webSendLock,
  records: localRecordStore(),
  signer: thirdwebSigner,
  capable: ethereumByEmailNow,
});
