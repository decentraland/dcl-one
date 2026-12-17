// from: marketplace@3bf3662f:webapp/src/components/AssetAction (AssetAction.css), ManaField, ConfirmInputValueModal,
//       Wallet (the signed-out redirect of ProtectedRoute), lib/date (formatDistanceToNow)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { Button, InputWebCreatorTools, Modal, ShopManaMark } from "@dcl/one-ui";
import type { CSSProperties, ReactNode } from "react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";

import { rarityMedia } from "@shop/discovery/lib/rarity";
import { isPolygon } from "@shop/model/chain";
import { parseTypedMana, typedManaProblem } from "@shop/model/money";
import SignInGate from "../../land/SignInGate";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import "./tokenactions.css";

export function TokenActionRoot({ children, rarity }: { children: ReactNode; rarity?: string | null }) {
  const media = rarity ? rarityMedia(rarity) : "none";
  return (
    <div className="shop-ta" style={media !== "none" ? ({ "--ta-media": `${media}, #242129` } as CSSProperties) : undefined}>
      {children}
    </div>
  );
}

export function RequireSignIn({ children }: { children: ReactNode }) {
  const { account, host } = useShopWallet();
  if (!account)
    return (
      <div className="shop-ta-signin">
        <SignInGate onSignIn={host?.onSignIn} />
      </div>
    );
  return <>{children}</>;
}

export function manaNetwork(chainId: number): "polygon" | "ethereum" {
  return isPolygon(chainId) ? "polygon" : "ethereum";
}

export function ConfirmValueModal({
  title = "Please confirm",
  content,
  value,
  label = "Price",
  mana,
  busy,
  footer,
  onConfirm,
  onCancel,
  testId,
}: {
  title?: string;
  content: ReactNode;
  /** The MANA to type again, as an exact amount ("2.5"); null asks for nothing. */
  value: string | null;
  label?: string;
  mana?: "polygon" | "ethereum";
  busy?: boolean;
  footer?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  testId?: string;
}) {
  const [typed, setTyped] = useState("");
  const priceInputRef = useRef<HTMLInputElement>(null);
  const matches = value === null || (parseTypedMana(typed) !== null && parseTypedMana(typed) === parseTypedMana(value));
  if (typeof document === "undefined") return null;
  // Keep the price input outside the bid form so Enter cannot submit that form again.
  return createPortal(
    <Modal
      title={title}
      className="shop-ta-confirm"
      data-testid={testId}
      description={content}
      dismissible={!busy}
      closeButton={!busy}
      onClose={onCancel}
      initialFocusRef={priceInputRef}
      actions={
        <>
          <Button variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button disabled={busy || !matches} onClick={onConfirm}>Proceed</Button>
        </>
      }
    >
      {value !== null ? (
        <InputWebCreatorTools
          ref={priceInputRef}
          label={label}
          aria-label={`Confirm the ${label.toLowerCase()}`}
          inputMode="decimal"
          value={typed}
          placeholder={value}
          error={typedManaProblem(typed)}
          leadingIcon={mana ? <ShopManaMark size={16} network={mana} tip={false} /> : undefined}
          disabled={busy}
          onChange={(e) => setTyped(e.target.value)}
        />
      ) : null}
      {footer}
    </Modal>,
    document.body,
  );
}

const UNITS: [number, string][] = [
  [365 * 86_400_000, "year"],
  [30 * 86_400_000, "month"],
  [86_400_000, "day"],
  [3_600_000, "hour"],
  [60_000, "minute"],
];

export function distanceToNow(ms: number, { addSuffix = false, now = Date.now() }: { addSuffix?: boolean; now?: number } = {}): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  let text = "less than a minute";
  for (const [size, unit] of UNITS) {
    if (abs >= size) {
      const n = Math.round(abs / size);
      text = `${unit === "hour" || unit === "month" || unit === "year" ? "about " : ""}${n} ${unit}${n === 1 ? "" : "s"}`;
      break;
    }
  }
  if (!addSuffix) return text;
  return diff < 0 ? `${text} ago` : `in ${text}`;
}

export function categoryLabel(category: string): string {
  switch (category) {
    case "wearable":
      return "Wearable";
    case "emote":
      return "Emote";
    case "ens":
      return "Name";
    case "parcel":
      return "Parcel";
    case "estate":
      return "Estate";
    default:
      return "Item";
  }
}

export function dateInputValue(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function dateInputMs(value: string): number {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y!, (m ?? 1) - 1, d ?? 1).getTime();
}
