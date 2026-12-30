// What an email account that rents out its LAND does with it on Ethereum, from its own address: it takes the LAND back from
// the Rentals contract once its rental is over, or withdraws its open rental listing (market/ethereum's `takeBack` and
// `withdrawRental`). The contract is read as the dialog opens, and what is confirmed is what that read said: a LAND rented
// since is told so, and nothing is sent.
import { GeneralVerified } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useEffect, useMemo } from "react";
import { createPortal } from "react-dom";

import type { RentalListing } from "@shop/land/rentalTerms";
import { sameAddress } from "@shop/model/address";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogNote, DialogShell, ProcessingBody } from "../checkout/components/CheckoutDialog";
import { useSendsOnEthereum } from "../detail/lib/useEthereumPay";
import { BlockedBody, DialogHint, TokenAsset, TokenDoneBody, useSignerBlock, type Block } from "../market/components/tokenDialog";
import { useEthereumAction } from "../market/components/useEthereumAction";
import { headBlock } from "../market/ethereum/chain";
import type { EthereumPurchaseEnv } from "../market/ethereum/useEthereumPurchase";
import { rentedAssetAt, type EthereumPurchase } from "../market/ethereum/venue";
import { useEthereumAfterSignIn } from "../market/signerAway";
import { isEthereumChain } from "@shop/market/lib/sendIntent";
import { dateText } from "./format";
import type { RentalTxKind } from "./RentalTxModal";
import { useResource } from "./useResource";

type Asset = { chainId: number; contractAddress: string; tokenId: string; name: string; image: string; category: "parcel" | "estate" };

export type EthereumRentalActionProps = {
  kind: RentalTxKind;
  asset: Asset;
  /** The listing as the page showed it when the dialog opened. */
  rental: RentalListing;
  /** The chain says it is done, once. */
  onEnded(): void;
  onClose(ended: boolean): void;
  env?: EthereumPurchaseEnv;
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export default function EthereumRentalAction(props: EthereumRentalActionProps) {
  return createPortal(<RentalAction {...props} />, document.body);
}

function RentalAction({ kind, asset, rental, onEnded, onClose, env }: EthereumRentalActionProps) {
  const { account } = useShopWallet();
  const capable = useSendsOnEthereum(asset);
  const claim = kind === "claim";
  const signsInFirst = useEthereumAfterSignIn();
  const signerBlock = useSignerBlock({ what: claim ? "Claiming LAND back" : "Removing listings", managed: true, sendsOn: null });
  const word = asset.category === "estate" ? "Estate" : "parcel";
  const { chainId, contractAddress: contract, tokenId } = asset;
  const read = useResource(
    account && isEthereumChain(chainId) ? async () => rentedAssetAt({ contract, tokenId: BigInt(tokenId), lessor: account }, chainId, await headBlock(chainId), pause) : null,
    [account, chainId, contract, tokenId],
  );
  const held = read.data;
  const own = !!account && held?.lessor === account.toLowerCase();
  const signedIndex = rental.nonces[2];
  const expiresAt = BigInt(Math.floor(rental.expiration / 1000));
  // What stops it, by what the contract said: the store asks again before anything is sent.
  const ended = !held ? null : claim ? (!own ? "back" : held.until >= held.time ? "rented" : null) : !sameAddress(rental.lessor, account) || signedIndex === undefined || held.index !== BigInt(signedIndex) ? "gone" : held.time > expiresAt ? "expired" : null;
  const reviewed = useMemo(() => {
    if (!held || ended || !account || !isEthereumChain(chainId)) return null;
    const args = { lessor: account.toLowerCase(), contract: contract.toLowerCase(), tokenId: BigInt(tokenId), until: held.until };
    const item = { name: asset.name, kind: asset.category === "estate" ? "Estate" : "LAND", image: asset.image || undefined };
    const purchase: EthereumPurchase = { kind: "action", chainId, action: claim ? { name: "takeBack", args } : { name: "withdrawRental", args: { ...args, index: held.index, expiresAt } }, item };
    return { purchase };
    // The same action while the contract's answer is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [held, ended, account, claim]);
  const testId = claim ? "shop-claim" : "shop-remove-rental";
  const { view, done, close, screen, fee, ready } = useEthereumAction({
    reviewed,
    account,
    purpose: claim ? "take-back" : "unlist",
    done: claim ? "taken-back" : "unlisted",
    feeTestId: `${testId}-fee`,
    onClose: () => onClose(false),
    env,
  });
  useEffect(() => {
    if (done) onEnded();
    // Once, as it ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);
  // Somebody can rent it right before its removal: the contract, as it is after, says so.
  const looksAgain = !!done && !claim && !!held && !!account && isEthereumChain(chainId);
  const after = useResource(
    looksAgain
      ? async () => {
          for (let i = 0; i < 5; i++) {
            const now = await rentedAssetAt({ contract, tokenId: BigInt(tokenId), lessor: account }, chainId, await headBlock(chainId), pause);
            // Another node may not have the removal's block yet.
            if (now.index > held.index) return now;
            await pause(2_000);
          }
          throw new Error("The removal doesn't show yet.");
        }
      : null,
    [done],
  );
  const rentedUntil = after.data && after.data.lessor === account?.toLowerCase() && after.data.until > (held?.until ?? 0n) ? after.data.until : null;
  const named = <strong>{asset.name}</strong>;
  const finish = () => onClose(true);

  if (looksAgain && (after.status === "idle" || after.status === "loading"))
    return (
      <DialogShell title="Remove rental listing" subject={asset.name} testId={testId} busy={false} onClose={finish} phase="done" status="Checking the rental…">
        <ProcessingBody text="Checking the rental…" />
      </DialogShell>
    );
  if (done && rentedUntil !== null)
    return (
      <DialogShell title="Someone rented it first" subject={asset.name} testId={testId} busy={false} onClose={() => onClose(false)} phase="done" status={`${asset.name} is rented.`}>
        <BlockedBody
          asset={<TokenAsset token={{ name: asset.name, category: asset.category, image: asset.image }} />}
          block={{ text: <>Someone rented {named} right before its listing was removed. It&apos;s rented until {dateText(Number(rentedUntil) * 1000)}, and you can claim it back after that. The network fee was charged.</> }}
          onClose={() => onClose(false)}
          testId={`${testId}-rented`}
        />
      </DialogShell>
    );
  if (done)
    return (
      <DialogShell title={claim ? "LAND claimed back!" : "Listing removed!"} titleIcon={<GeneralVerified size={32} />} subject={asset.name} testId={testId} busy={false} onClose={finish} phase="done" status={claim ? `${asset.name} is back in your account.` : `Rental listing removed for ${asset.name}.`}>
        <TokenDoneBody testId={`${testId}-done`} text={claim ? <>{named} is back in your account.</> : <>Your open rental listings of {named} are removed, so nobody can rent it from them. They can still show in the Shop for a few minutes.{after.status !== "ready" ? " We couldn't check whether someone rented it right before: look at its page in a few minutes." : null}</>}>
          <DialogCtas stack>
            {view.txUrl ? (
              <DialogLinkButton variant="secondary" href={view.txUrl} target="_blank" rel="noreferrer">
                View transaction
              </DialogLinkButton>
            ) : null}
            <DialogButton variant="primary" onClick={finish}>
              Done
            </DialogButton>
          </DialogCtas>
        </TokenDoneBody>
      </DialogShell>
    );
  if (screen) return screen;

  const title = claim ? `Claim ${word} back` : "Remove rental listing";
  const shell = { title, subject: asset.name, testId, onClose: close, phase: "review", status: "" };
  const block: Block | null = !capable
    ? (signsInFirst && signerBlock) || { text: claim ? <>Claiming LAND back from this account isn&apos;t available right now.</> : <>Removing listings from this account isn&apos;t available right now.</> }
    : read.status === "error"
      ? { text: "We couldn't check the rental. Try again in a moment.", action: <DialogButton variant="primary" onClick={read.reload}>Try again</DialogButton> }
      : ended === "back"
        ? { text: <>{named} isn&apos;t in a rental of yours, so there&apos;s nothing to claim. It can take a few minutes to show here.</> }
        : ended === "rented" && held
          ? { text: <>{named} is rented until {dateText(Number(held.until) * 1000)}. You can claim it back after that.</> }
          : ended === "expired"
            ? { text: <>This listing of {named} already ended by itself, so there&apos;s nothing to remove.</> }
            : ended === "gone"
              ? { text: <>This listing of {named} isn&apos;t open anymore: it was removed or someone rented it. It can take a few minutes to show here.</> }
              : null;
  const card = <TokenAsset token={{ name: asset.name, category: asset.category, image: asset.image }} />;
  if (block)
    return (
      <DialogShell {...shell} busy={false}>
        <BlockedBody asset={card} block={block} onClose={close} testId={`${testId}-blocked`} />
      </DialogShell>
    );
  if (!reviewed)
    return (
      <DialogShell {...shell} busy={false}>
        <ProcessingBody text="Checking the rental…" />
      </DialogShell>
    );
  return (
    <DialogShell {...shell} busy={view.busy}>
      <DialogBody testId={`${testId}-confirm`}>
        {card}
        <DialogNote>{claim ? <>The rental of {named} is over. Claim it back to your account?</> : <>Remove the rental listing of {named}? This ends every open rental listing you have for it.</>}</DialogNote>
        {fee}
        {claim ? <DialogHint testId={`${testId}-open`}>If you also have an open rental listing for it, claiming doesn&apos;t remove it: it can be rented again until you do.</DialogHint> : null}
        {claim ? null : <DialogHint testId={`${testId}-expires`}>If you do nothing, the listing ends by itself on {dateText(rental.expiration)}, at no cost.</DialogHint>}
        <DialogCtas stack>
          <DialogButton variant="secondary" onClick={close} disabled={view.busy}>
            Cancel
          </DialogButton>
          <DialogButton variant="primary" onClick={() => void view.confirm()} disabled={!ready}>
            {claim ? "Claim back" : "Remove listing"}
          </DialogButton>
        </DialogCtas>
        {view.review ? <DialogHint>Confirming here sends it from your email account.</DialogHint> : null}
      </DialogBody>
    </DialogShell>
  );
}
