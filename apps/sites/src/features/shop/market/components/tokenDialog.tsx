// What the dialogs of one token share (the transfer, putting it up for sale, removing its listing): the purchase modal's row
// for it, why this account can't act on it now, the profile an address has, how it ended well, and the token while it loads.

import { CartItem, DclLogo, ItemThumb, ProfilePic, ShopNameCardArt, cardRarity, shopModalIllustrationErrorUrl, shopModalIllustrationSuccessUrl } from "@dcl/one-ui";
import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { accountLabel, accountName, shortAddress } from "@shop/model/address";
import { chainLabel, type ChainId } from "@shop/model/chain";
import type { ManaWei } from "@shop/model/money";
import { DialogBody, DialogButton, DialogCtas, DialogShell, DialogWarning, ErrorBody, LoadingBody } from "../../checkout/components/CheckoutDialog";
import { useManaRate } from "../../credits/hooks";
import { ManaAmount, manaNetworkOf, useShopProvider } from "./kit";
import { manaInUsd } from "./OfferDialog";
import { useToken, type TokenRecord } from "./TokenAction";
import styles from "./tokenDialog.module.css";

const KIND: Record<string, string> = { wearable: "Wearable", emote: "Emote", ens: "NAME", parcel: "Parcel", estate: "Estate" };
export const tokenKind = (token: Pick<TokenRecord, "category">) => KIND[token.category] ?? "Item";
export const tokenName = (token: Pick<TokenRecord, "category" | "name">) => (token.category === "ens" ? `${token.name}.dcl.eth` : token.name);

/** What a dialog draws and names of a token, or of an item that an offer is on. */
export type DialogAsset = Pick<TokenRecord, "category" | "name" | "image"> & { rarity?: string | null; issuedId?: string | null };

/** The token as the purchase modals draw an item. */
export function TokenAsset({ token, price = null }: { token: DialogAsset; price?: ReactNode }) {
  if (token.category === "ens")
    return <CartItem art={<ShopNameCardArt name={token.name} size="regular" />} title={tokenName(token)} creator={{ name: "Decentraland NAMEs", avatar: <DclLogo size={20} /> }} price={price} />;
  return (
    <CartItem
      art={<ItemThumb image={token.image || undefined} rarity={cardRarity(token.rarity)} size={137} />}
      title={token.name}
      creator={{ name: token.issuedId ? `${tokenKind(token)} #${token.issuedId}` : tokenKind(token) }}
      price={price}
    />
  );
}

/** An address that is about to receive something: whose profile it is, when it has one, and the whole address. */
export function AddressCard({ label, address, testId }: { label: string; address: string; testId: string }) {
  const { profile } = useCreatorProfile(address);
  const { name, tag } = accountName(address, profile);
  const named = name !== shortAddress(address);
  return (
    <div className={styles.account}>
      {named ? <ProfilePic size={40} name={name} src={profile?.picture || undefined} alt="" fallback="initial" seed={address} /> : null}
      <div className={styles.accountText}>
        <span className={styles.label}>{label}</span>
        {named ? (
          <bdi className={styles.name} dir="auto" data-testid={`${testId}-name`}>
            {name + tag}
          </bdi>
        ) : null}
        <span className={named ? styles.addressUnder : styles.address} dir="ltr" data-testid={testId}>
          {address}
        </span>
      </div>
    </div>
  );
}

/** What an address is called in a sentence: its profile's name, or the short address. The whole address is its title. */
export function AddressName({ address }: { address: string }) {
  const { profile } = useCreatorProfile(address);
  return (
    <bdi className={styles.strong} dir="auto" title={address}>
      {accountLabel(address, profile)}
    </bdi>
  );
}

/** A token's name in a sentence. */
export function TokenNameText({ token }: { token: Pick<DialogAsset, "category" | "name"> }) {
  return (
    <b className={styles.strong}>
      <bdi dir="auto">{tokenName(token)}</bdi>
    </b>
  );
}

/** A price and what it is worth, for the one who gets it. */
export function WorthPrice({ wei, chainId, testId }: { wei: ManaWei; chainId: number; testId: string }) {
  const usd = manaInUsd(wei, useManaRate().data);
  return (
    <span className={styles.worth}>
      <span data-testid={testId}>
        <ManaAmount wei={wei} network={manaNetworkOf(chainId)} />
      </span>
      {usd ? <span className={styles.usd}>{usd}</span> : null}
    </span>
  );
}

export type Block = { text: ReactNode; action?: ReactNode };

/**
 * Why this account's wallet can't sign for `what` now, and what would let it; null when it can. `managed`: a web2 account's
 * in-app signer may sign it. `sendsOn`: the chain the wallet sends it from, or null for one it only signs.
 */
export function useSignerBlock({ what, managed, sendsOn }: { what: ReactNode; managed: boolean; sendsOn: ChainId | null }): Block | null {
  const wallet = useShopWallet();
  const provider = useShopProvider({ managed });
  const { host } = wallet;
  if (!wallet.account)
    return {
      text: <>Sign in to continue.</>,
      action: host?.onSignIn ? (
        <DialogButton variant="primary" onClick={() => host.onSignIn?.()}>
          Sign in
        </DialogButton>
      ) : undefined,
    };
  if (!provider)
    return {
      text: <>{what} needs a web3 wallet.</>,
      action: host?.onConnectWallet ? (
        <DialogButton variant="primary" onClick={() => host.onConnectWallet?.()}>
          Connect a wallet
        </DialogButton>
      ) : undefined,
    };
  if (wallet.accountMismatch && wallet.walletAccount)
    return {
      text: (
        <>
          Your wallet is on <b>{shortAddress(wallet.walletAccount)}</b>, but you&apos;re signed in as <b>{shortAddress(wallet.account)}</b>. Switch it back, or sign in with it.
        </>
      ),
      action: host?.onSwitchAccount ? <DialogButton variant="primary" onClick={() => host.onSwitchAccount?.()}>{`Sign in as ${shortAddress(wallet.walletAccount)}`}</DialogButton> : undefined,
    };
  if (sendsOn !== null && wallet.chainId !== null && wallet.chainId !== sendsOn)
    return {
      text: (
        <>
          Your wallet is on <b>{chainLabel(wallet.chainId)}</b>. {what} runs on <b>{chainLabel(sendsOn)}</b>.
        </>
      ),
      action: (
        <DialogButton variant="primary" disabled={wallet.pendingChainId !== null} onClick={() => void wallet.switchTo(sendsOn)} data-testid="token-dialog-switch">
          {wallet.pendingChainId !== null ? "Confirm in your wallet…" : `Switch to ${chainLabel(sendsOn)}`}
        </DialogButton>
      ),
    };
  return null;
}

/** The token with why nothing can be done with it now. */
export function BlockedBody({ asset, block, onClose, testId }: { asset: ReactNode; block: Block; onClose: () => void; testId: string }) {
  return (
    <DialogBody testId={testId}>
      {asset}
      <DialogWarning>{block.text}</DialogWarning>
      <DialogCtas stack>
        <DialogButton variant="secondary" onClick={onClose}>
          {block.action ? "Cancel" : "Close"}
        </DialogButton>
        {block.action}
      </DialogCtas>
    </DialogBody>
  );
}

/** How it ended: what happened, and where to go from there. `failed`: with the cross, as a write that didn't go out. */
export function TokenDoneBody({ testId, text, failed = false, children }: { testId: string; text: ReactNode; failed?: boolean; children: ReactNode }) {
  return (
    <DialogBody testId={testId}>
      <div className={styles.done}>
        <img className={styles.illustration} src={failed ? shopModalIllustrationErrorUrl : shopModalIllustrationSuccessUrl} alt="" width={60} height={60} />
        <p className={styles.doneText} role={failed ? "alert" : undefined}>
          {text}
        </p>
      </div>
      {children}
    </DialogBody>
  );
}

/** The dialog's first words, over what it shows. */
export function DialogLead({ children }: { children: ReactNode }) {
  return <p className={styles.lead}>{children}</p>;
}

/** A line under the rest, in smaller type. */
export function DialogHint({ testId, children }: { testId?: string; children: ReactNode }) {
  return (
    <p className={styles.hint} data-testid={testId}>
      {children}
    </p>
  );
}

export type SummaryRow = { label: string; value: ReactNode; testId?: string };

/** What a write gives and gets, a row each: the label on the left, the value on the right. */
export function SummaryRows({ rows, testId }: { rows: SummaryRow[]; testId?: string }) {
  return (
    <dl className={styles.summary} data-testid={testId}>
      {rows.map((row) => (
        <div key={row.label} className={styles.summaryRow}>
          <dt>{row.label}</dt>
          <dd data-testid={row.testId}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** One figure of a write, such as its network fee: the label, then the amount and what it is worth. */
export function FeeRow({ label, value, worth, testId }: { label: string; value: ReactNode; worth?: ReactNode; testId?: string }) {
  return (
    <div className={styles.feeRow} data-testid={testId}>
      <span className={styles.feeLabel}>{label}</span>
      <span className={styles.feeValue}>
        <b>{value}</b>
        {worth ? <span>{worth}</span> : null}
      </span>
    </div>
  );
}

/** A contract by its name and short address: on one line where both fit, else the address under the name, with no dot. */
/** A contract's whole address, for a row that names which one it is: a name can be anyone's. */
export function WholeAddress({ address, testId }: { address: string; testId: string }) {
  return (
    <span className={styles.addressLines}>
      <span className={styles.addressWhole} dir="ltr" data-testid={testId}>
        {address}
      </span>
    </span>
  );
}

export function ContractLine({ name, address }: { name: string; address: string }) {
  return (
    <span className={styles.contract}>
      <span>{name}</span>
      <span className={styles.contractDot}> · </span>
      <span className={styles.contractAddress} dir="ltr">
        {shortAddress(address)}
      </span>
    </span>
  );
}

/**
 * Who an address is, for a row that names where something goes: its profile's name over the whole address, which no name
 * can change.
 */
export function AddressLines({ address, testId }: { address: string; testId: string }) {
  const { profile } = useCreatorProfile(address);
  const { name, tag } = accountName(address, profile);
  const named = name !== shortAddress(address);
  return (
    <span className={styles.addressLines}>
      {named ? (
        <bdi className={styles.addressName} dir="auto" data-testid={`${testId}-name`}>
          {name + tag}
        </bdi>
      ) : null}
      <span className={styles.addressWhole} dir="ltr" data-testid={testId}>
        {address}
      </span>
    </span>
  );
}

type Kept = { account: string | null } | null;
export type TokenDialogSlot = { key: string; keep: (kept: Kept) => void };

/**
 * Whether the account changed since this dialog opened. `on`: it waits for a write, or says how one ended, and keeps its screen
 * through that change: a write that may have gone out is never replaced by a fresh form.
 */
export function useKeptScreen(keep: TokenDialogSlot["keep"], on: boolean): boolean {
  const { account } = useShopWallet();
  const [openedAs] = useState(account);
  useLayoutEffect(() => keep(on ? { account: openedAs } : null), [keep, on, openedAs]);
  return account !== openedAs;
}

/** A dialog over a token's page, once the token is read. Another token starts over, and so does another account (`useKeptScreen`). */
export function TokenDialog({ contractAddress, tokenId, title, testId, onClose, children }: { contractAddress: string; tokenId: string; title: string; testId: string; onClose: () => void; children: (token: TokenRecord, slot: TokenDialogSlot) => ReactNode }) {
  const { account } = useShopWallet();
  const [kept, setKept] = useState<Kept>(null);
  const query = useToken(contractAddress, tokenId);
  if (typeof document === "undefined") return null;
  const token = query.data;
  return createPortal(
    token ? (
      children(token, { key: [kept ? kept.account : account, token.chainId, token.contractAddress, token.tokenId].join(":"), keep: setKept })
    ) : (
      <DialogShell title={title} testId={testId} busy={false} onClose={onClose} tall={query.isPending} status={query.isPending ? "Loading the item…" : ""}>
        {query.isPending ? (
          <LoadingBody />
        ) : (
          <ErrorBody
            headline={query.isError ? "We couldn't load this item." : "This item doesn't exist, or isn't listed here yet."}
            message={null}
            onClose={onClose}
            onRetry={query.isError ? () => void query.refetch() : undefined}
          />
        )}
      </DialogShell>
    ),
    document.body,
  );
}
