# Recovering a listing removal in the web Shop

## Decision

The web Shop shares removal state between the removal and price change dialogs. A seller can leave either dialog after asking a wallet or relay to take down a listing. Opening it again, including in another tab, must keep the possibility that the first request went out.

During a removal the page holds a Web Lock for the seller, chain, NFT contract and token. Under that lock it checks for an earlier attempt and writes and reads back a record in local storage before asking the wallet. A signed listing is identified by its trade id. An on-chain order also needs its marketplace address. Without a lock or writable storage the Shop stops before sending the removal.

The record holds an attempt id, status, an optional transaction hash, the relay nonce when applicable and whether this attempt replaced an uncertain one. The seller's confirmation, authority to sign, signature and transaction payload stay out of storage. Another attempt can proceed after a definite refusal or a matching revert. A lost answer stays uncertain. A transaction receipt, an on-chain cancellation of the signature, or the end of the exact on-chain order lets the dialog report the result. A negative lookup or the passage of time cannot release an uncertain attempt. An empty or replaced order slot without a successful receipt shows that the listing is inactive. It does not show whether the item sold or the seller removed it. Confirmation stays associated with that listing while the catalogue catches up. A new listing has a separate identity.

Only the removal dialog offers a manual retry. It asks for a fresh review after warning about a possible second fee for wallet transactions. Before sending a retry, the dialog checks the receipt when available and checks the order slot or signed cancellation if the receipt is inconclusive. Under the token lock, the retry must still match the exact attempt shown. A refused retry restores the previous record. A reverted replacement alone cannot prove that the earlier request failed. Before signing on Polygon the Shop records the relay nonce. If the nonce is unchanged the retry signs at that same nonce, so only one transaction can run. A lower nonce blocks the retry. A higher one means the earlier request can no longer run.

Changing a price checks the supported on-chain marketplaces for other open orders by the seller before asking for permission and again before removal. Only the order being replaced on its own marketplace is excluded. A known conflict stops the change immediately. Without a conflict, every check must succeed before the current listing can be removed. The server still checks for conflicts at publication because an order can appear in the meantime. Recovery never signs or posts a replacement on its own.

## Limits

The coordination covers tabs that share an origin and browser storage. Clearing that storage or changing devices loses the record. Browser storage can block a repeat, but cannot establish ownership or authorize a write. If a browser closes before sending or loses the answer without a transaction hash, the Shop may be unable to prove that a new attempt is safe. An ambiguous removal blocks automatic retries and price changes. The seller can choose to review another removal once the previous tab releases the lock.
