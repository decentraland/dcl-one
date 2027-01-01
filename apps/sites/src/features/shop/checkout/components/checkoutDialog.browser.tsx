// The checkout dialogs' shell (CheckoutDialog.tsx), the real one over a page with a control of its own, for
// CheckoutDialog.browser.test.ts: focus, Tab, Escape and the backdrop in a real browser's top layer, which jsdom has
// not. The state the test saves in sessionStorage (`fixture`) picks the case:
//   - `busy=1`: a purchase on its way, with no control at all;
//   - `wallet=above` or `wallet=before`: a wallet's dialog (the shared Modal, not the kit's) opened above the checkout,
//     drawn after it or before it in the page;
//   - `steps=1`: a purchase that shows its steps in the same dialog, in the shape with a title bar, which neither Escape
//     nor a press outside closes, and goes back to its own shape once they end;
//   - `long=1`: a body taller than a short window, ending in the screen's buttons;
//   - `nested=1`: a wallet's dialog (the shared Modal) rendered as a React child of the checkout, in a portal, with two
//     controls of its own;
//   - `labels=switch`, `labels=switching` or `labels=tx`: the resale dialogs' rows whose label is too long to share a
//     phone's row (LegacyOrderBuy.tsx, LandTradeBuy.tsx): Cancel with Switch to Ethereum, Cancel with the switch's
//     disabled "Confirm in your wallet…", and Close with the View transaction link; `labels=credits`, the no-funds
//     screen's Cancel with Buy Credits, side by side; `labels=packs`, its four Credits packs in the wide card (`labels=body-packs`, inside the
//     scrolling body with its warning and buttons);
//     `labels=asset`, an item row whose name is too long for one line, bought three times (`&mana=<wei>`: priced in
//     MANA on Ethereum, that exact amount); `labels=complete&n=<count>`, the success screen with that many purchased
//     items (the first bought three times); `labels=items`, two item rows in their list; `labels=processing`, the
//     processing screen.
// The page writes the state on <html> once drawn, and counts on <html> each time the dialog asks to close.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/foundations/typography/inter.css";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { CreditsPack, JumpInCTA, Modal } from "@dcl/one-ui";
import { CompleteBody, DialogAsset, DialogAssetList, DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogShell, ProcessingBody } from "./CheckoutDialog";
import styles from "./CheckoutDialog.module.css";
import { manaWei } from "@shop/model/money";

document.body.style.margin = "0";
const state = sessionStorage.getItem("fixture") ?? "";
const options = new URLSearchParams(state);
const busy = options.get("busy") === "1";
const wallet = options.get("wallet");
const steps = options.get("steps") === "1";
const long = options.get("long") === "1";
const nested = options.get("nested") === "1";
const labels = options.get("labels");

const closed = () => {
  document.documentElement.dataset.closed = String(Number(document.documentElement.dataset.closed ?? 0) + 1);
};

/** The purchase's own controls: a pack whose press disables it, a network switch whose press removes it, and Cancel. */
function Purchase({ onClose, switched }: { onClose(): void; switched?: boolean }) {
  const [ordering, setOrdering] = useState(false);
  const [gone, setGone] = useState(false);
  if (busy) return <p>Completing your purchase…</p>;
  if (labels === "tx")
    return (
      <DialogCtas stack>
        <DialogButton variant="secondary" onClick={onClose} data-testid="cancel">
          Close
        </DialogButton>
        <DialogLinkButton variant="primary" href={`https://etherscan.io/tx/0x${"a".repeat(64)}`} target="_blank" rel="noreferrer" data-testid="long">
          View transaction
        </DialogLinkButton>
      </DialogCtas>
    );
  if (labels === "complete") {
    const n = Number(options.get("n") ?? 1);
    return (
      <CompleteBody
        testId="complete"
        lines={Array.from({ length: n }, (_, i) => ({ key: String(i), display: { name: `Item ${i + 1}`, category: "wearable", wearableCategory: "hat", rarity: "epic" }, quantity: i === 0 ? 3 : 1 }))}
        ctas={
          <DialogCtas stack>
            <DialogButton variant="secondary" onClick={onClose} data-testid="cancel">
              Continue shopping
            </DialogButton>
            <JumpInCTA size="lg" viewport="responsive" label="Try in world" href="https://decentraland.org/jump" target="_blank" rel="noreferrer" data-testid="long" />
          </DialogCtas>
        }
      >
        Your purchase was successful! You can find it in My Items.
      </CompleteBody>
    );
  }
  if (labels === "processing") return <ProcessingBody text="Completing transaction..." />;
  if (labels === "items")
    return (
      <DialogBody>
        <DialogAssetList>
          {["Rainbow Hat", "Neon Jacket"].map((name) => (
            <DialogAsset key={name} display={{ name, category: "wearable", wearableCategory: "hat", rarity: "epic" }} priceCredits={12} testId="asset" />
          ))}
        </DialogAssetList>
      </DialogBody>
    );
  if (labels === "asset") {
    const mana = options.get("mana");
    return (
      <DialogAsset
        display={{ name: "A very long wearable name that never fits on one line of the dialog", category: "wearable", wearableCategory: "hat", rarity: "epic", creator: options.get("creator") ?? undefined }}
        priceCredits={12}
        priceMana={mana ? { network: "ethereum", wei: manaWei(BigInt(mana)) } : undefined}
        quantity={3}
        testId="asset"
        priceTestId="asset-price"
      />
    );
  }
  if (labels === "packs" || labels === "body-packs") {
    const packs = (
      <fieldset className={styles.packs} data-testid="packs">
        {[
          [40, "5.99"],
          [100, "11.99"],
          [260, "29.99"],
          [540, "59.99"],
        ].map(([credits, usd]) => (
          <CreditsPack key={credits} name="packs" value={String(credits)} checked={credits === 40} onSelect={() => {}} credits={String(credits)} usd={`($${usd})`} />
        ))}
      </fieldset>
    );
    // As the no-funds screen draws them: in the scrolling body, between the warning and the buttons.
    return labels === "packs" ? (
      packs
    ) : (
      <DialogBody>
        <p style={{ margin: 0 }}>Insufficient Funds.</p>
        {packs}
        <DialogCtas>
          <DialogButton variant="secondary" onClick={onClose} data-testid="cancel">
            Cancel
          </DialogButton>
          <DialogButton variant="primary" data-testid="long">
            Buy Credits
          </DialogButton>
        </DialogCtas>
      </DialogBody>
    );
  }
  if (labels === "credits")
    return (
      <DialogCtas>
        <DialogButton variant="secondary" onClick={onClose} data-testid="cancel">
          Cancel
        </DialogButton>
        <DialogButton variant="primary" data-testid="long">
          Buy Credits
        </DialogButton>
      </DialogCtas>
    );
  if (labels === "switch" || labels === "switching")
    return (
      <DialogCtas stack>
        <DialogButton variant="secondary" onClick={onClose} data-testid="cancel">
          Cancel
        </DialogButton>
        <DialogButton variant="primary" disabled={labels === "switching"} data-testid="long">
          {labels === "switching" ? "Confirm in your wallet…" : "Switch to Ethereum"}
        </DialogButton>
      </DialogCtas>
    );
  if (long)
    return (
      <>
        {Array.from({ length: 12 }, (_, n) => (
          <p key={n} style={{ margin: 0, minHeight: 48 }}>
            Line {n + 1}
          </p>
        ))}
        <DialogCtas>
          <DialogButton variant="secondary" onClick={onClose} data-testid="cancel">
            Cancel
          </DialogButton>
          <DialogButton variant="primary" data-testid="buy">
            Buy
          </DialogButton>
        </DialogCtas>
      </>
    );
  return (
    <>
      <button type="button" data-testid="pack" disabled={ordering} onClick={() => setOrdering(true)}>
        Buy pack
      </button>
      {gone || switched ? null : (
        <button type="button" data-testid="switch" onClick={() => setGone(true)}>
          Switch network
        </button>
      )}
      <button type="button" data-testid="cancel" onClick={onClose}>
        Cancel
      </button>
    </>
  );
}

/** A wallet's dialog over the purchase: Approve, pressed, goes, and the purchase's own screen changes in the same render. */
function Wallet({ onApprove, approved }: { onApprove(): void; approved: boolean }) {
  return (
    <Modal title="Wallet" closeButton={false} dismissible={false} onClose={() => {}} data-testid="wallet">
      {approved ? (
        <p>Approved</p>
      ) : (
        <button type="button" data-testid="approve" onClick={onApprove}>
          Approve
        </button>
      )}
    </Modal>
  );
}

/** A wallet's dialog opened from inside the checkout: a React child of it, drawn in a portal on the page. */
function NestedWallet() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="open-nested" onClick={() => setOpen(true)}>
        Sign in your wallet
      </button>
      {open
        ? createPortal(
            <Modal title="Your wallet" closeButton={false} dismissible={false} onClose={() => {}} data-testid="nested-wallet">
              <button type="button" data-testid="nested-approve">
                Approve
              </button>
              <button type="button" data-testid="nested-reject">
                Reject
              </button>
            </Modal>,
            document.body,
          )
        : null}
    </>
  );
}

function Page() {
  const [open, setOpen] = useState(false);
  const [stepping, setStepping] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [approved, setApproved] = useState(false);
  const close = () => {
    closed();
    if (!busy) setOpen(false);
  };
  useEffect(() => {
    document.documentElement.dataset.fixture = state;
  }, []);
  const walletNode = walletOpen ? <Wallet approved={approved} onApprove={() => setApproved(true)} /> : null;
  return (
    <>
      <button type="button" data-testid="page-action">
        Page action
      </button>
      <button type="button" data-testid="buy-now" onClick={() => setOpen(true)}>
        Buy now
      </button>
      {wallet === "before" ? walletNode : null}
      {open ? (
        <DialogShell
          title={stepping ? "Complete your purchase" : "Buy Item"}
          titled={stepping}
          subject="Nacho Hat"
          balance={{ credits: 1250 }}
          testId="checkout"
          busy={busy}
          onClose={close}
          closeOnBackdrop={!stepping}
          closeOnEscape={!stepping}
          wide={labels === "packs" || labels === "body-packs"}
        >
          {stepping ? null : <Purchase onClose={close} switched={approved} />}
          {nested ? <NestedWallet /> : null}
          {steps ? (
            <button key={String(stepping)} type="button" data-testid={stepping ? "end-steps" : "start-steps"} onClick={() => setStepping(!stepping)}>
              {stepping ? "Authorize" : "Buy with MANA"}
            </button>
          ) : null}
          {wallet && !walletOpen ? (
            <button type="button" data-testid="open-wallet" onClick={() => setWalletOpen(true)}>
              Pay with wallet
            </button>
          ) : null}
        </DialogShell>
      ) : null}
      {wallet === "above" ? walletNode : null}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Page />);
