# ADR: Recovery of mainnet NAME purchases in the web Explorer

- Status: Accepted
- Date: 2026-12-02

## Context

The web Shop and the in-world Shop share contract calls. The web Shop keeps its registration hash in session storage. The cross-tab allowance hold described here covers checkouts started by the Explorer shell.

## Decision

The web Explorer shell owns the buyer's wallet and confirmation dialog. A HUD can ask the shell to review a NAME using Shop protocol v1, with method `mana` and mode `live`. The shell derives the buyer and the two mainnet contracts and checks the controller's fixed price of 100 MANA. The buyer pays Ethereum network fees. New sends require the production build switch `VITE_SHOP_NAME_ETHEREUM_MANA=true`, production chains, the remote flag `shop-name-ethereum-mana-in-world` (separate from item MANA payments), and a wallet adapter that positively identifies a direct mainnet transaction from the selected account. The generic Sites provider supplies no such qualification.

An approval to the controller can be used for any NAME. The shell therefore serializes checkouts for the same chain, buyer, token and spender across tabs at the same origin. On confirmation, the shell checks admission under the grant’s Web Lock, releases it to read the current terms and allowance, then reacquires it. It checks for a competing hold or an intervening checkout before it writes and reads back the exact next wallet call. The browser journal retains that hold when a tab closes.

A transaction hash belongs to a step only when the original wallet request returns it. The sending tab acquires a per-attempt Web Lock before invoking the wallet. It keeps this lock across the prompt and until it saves a returned hash. The buyer can end a genuinely unanswered request in that tab. A sibling tab can take over when the sender closes and the browser releases its lock. While a live sender holds an unsaved answer, both tabs retain the checkout hold.

Before sending, the shell rereads the attempt and consumes its single dispatch right under the same grant lock as End this checkout. It releases the lock before awaiting the wallet response. A buyer may explicitly end a hashless attempt, or one whose original hash has returned no receipt or a matching unfinalized receipt after Check again. The confirmation explains that the request can still land and incur fees. Consent is read back from durable storage before another label is admitted. The original request remains observable and the original label stays held while unresolved, unless the buyer removes that hold after a second confirmation explaining that a new checkout can then fail and cost gas. Any refusal before the wallet is asked, including a dispatch the buyer left or could not save, records the attempt as rejected. For a known hash the shell checks the finalized receipt and the transaction at its index in the canonical block. A registration also requires the registrar's matching NameRegistered event in that receipt. The event proves delivery even if the buyer transfers the NAME in the same block. Independent ownership at a finalized registrar block can appear in the dialog while the original checkout remains unresolved. A late approval never resumes a buyer-ended checkout: it ends it, and the label is no longer held.

## Consequences

Ordinary item and cart status can include a best-effort NAME snapshot without waiting for the grant lock or an Ethereum receipt. Only a fresh locked journal read can authorize a fallback. A busy lock or damaged record keeps fallback blocked. Receipt checks run on the watcher and on the buyer’s explicit status check.

The HUD asks `shop.nameStatus` for the current buyer’s journal before offering web registration or a simulation. This read remains available with live sends disabled. A browser without storage or Web Locks can hold no checkout, so the read reports none. An older shell can answer ordinary `shop.status` with an empty list despite a pending live checkout in another tab. A missing or unreadable journal keeps the buyer in the Explorer. A confirmed approval retains its hold until registration resolves or the buyer explicitly ends the approval-only checkout.
