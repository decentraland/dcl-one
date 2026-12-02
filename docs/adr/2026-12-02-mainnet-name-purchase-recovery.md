# ADR: Recovery of mainnet NAME purchases in the web Explorer

- Status: Accepted
- Date: 2026-12-02

## Context

The web Shop and the in-world Shop share contract calls. The web Shop keeps its registration hash in session storage. The cross-tab allowance hold described here covers checkouts started by the Explorer shell.

## Decision

The web Explorer shell owns the buyer's wallet and confirmation dialog. A HUD can ask the shell to review a NAME using Shop protocol v1, with method `mana` and mode `live`. The shell derives the buyer and the two mainnet contracts and checks the controller's fixed price of 100 MANA. The buyer pays Ethereum network fees. New sends require the production build switch `VITE_SHOP_NAME_ETHEREUM_MANA=true`, production chains, the in-world MANA rollout, and a wallet adapter that positively identifies a direct mainnet transaction from the selected account. The generic Sites provider supplies no such qualification.

An approval to the controller can be used for any NAME. The shell therefore serializes checkouts for the same chain, buyer, token and spender across tabs at the same origin. On confirmation, the shell checks admission under the grant’s Web Lock, releases it to read the current terms and allowance, then reacquires it. It checks for a competing hold or an intervening checkout before it writes and reads back the exact next wallet call. The browser journal retains that hold when a tab closes.

A transaction hash belongs to a step only when the original wallet request returns it. A hashless or replaced handoff can stay pending indefinitely. A scan for similar transactions cannot release an approval shared by several labels. For a known hash the shell checks the finalized receipt and the transaction at its index in the canonical block. A registration also requires the registrar's matching NameRegistered event in that receipt. The event proves delivery even if the buyer transfers the NAME in the same block.

## Consequences

Ordinary item and cart status can include a best-effort NAME snapshot without waiting for the grant lock or an Ethereum receipt. Only a fresh locked journal read can authorize a fallback. A busy lock or damaged record keeps fallback blocked. Receipt checks run on the watcher and on the buyer’s explicit status check.

The HUD asks `shop.nameStatus` for the current buyer’s journal before offering web registration or a simulation. This read remains available with live sends disabled. An older shell can answer ordinary `shop.status` with an empty list despite a pending live checkout in another tab. A missing or unreadable journal keeps the buyer in the Explorer. A confirmed approval retains its hold until registration resolves or the buyer explicitly ends the approval-only checkout.
