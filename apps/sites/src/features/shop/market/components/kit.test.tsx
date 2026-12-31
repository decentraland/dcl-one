// @vitest-environment jsdom
import "../../test-setup";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ShopApiError } from "@shop/api/client";
import { MetaTransactionError } from "../lib/metaTx";
import { TxPendingError, TxRevertedError } from "../lib/tx";
import { fakeWallet } from "../testing";
import { LoadFailure, useWrite, WriteStatus } from "./kit";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";

const HASH = `0x${"a".repeat(64)}`;
/** The notice with the text, as it is drawn and read out. */
const drawn = (text: RegExp) => {
  const notice = screen.getByText(text).closest<HTMLElement>("[data-tone]")!;
  return [notice.dataset.tone, notice.getAttribute("role")];
};

describe("WriteStatus", () => {
  it.each<[string, unknown, RegExp, "warning" | "error"]>([
    ["one still pending", new TxPendingError(HASH, "The sale"), /^The transaction is still pending\./, "warning"],
    ["one whose own message covers a pending transaction", new Error("Still confirming.", { cause: new TxPendingError(HASH, "The approval") }), /^Still confirming\.$/, "warning"],
    ["one the relay never answered for", new MetaTransactionError("timed out", "timeout"), /^We couldn't confirm whether the transaction went through\./, "warning"],
    ["one reverted", new TxRevertedError(HASH), /^The transaction was reverted on chain\./, "error"],
    ["one declined", Object.assign(new Error("rejected"), { code: 4001 }), /^The request was declined\./, "error"],
    ["one that failed for another reason", new Error("The listing ended."), /^The listing ended\.$/, "error"],
  ])("warns of a write that may still complete, and says that the others failed: %s", (_, error, text, tone) => {
    render(<WriteStatus state={{ kind: "failed", error }} />);
    expect(drawn(text)).toEqual([tone, "alert"]);
  });

  it("says that a write is done as a success, without interrupting", () => {
    render(<WriteStatus state={{ kind: "done", hash: HASH, label: "Listed." }} />);
    expect(drawn(/^Listed\.$/)).toEqual(["success", "status"]);
  });
});

describe("LoadFailure", () => {
  it("shows a failed read as an error, and an index that is catching up as a warning", () => {
    const { rerender } = render(<LoadFailure error={new Error("down")} what="Your items" />);
    expect(drawn(/^We couldn't load your items\.$/)).toEqual(["error", "alert"]);
    rerender(<LoadFailure error={new ShopApiError("behind", 503, "/v1/nfts", { source: "sales-index", message: "the sales index is not published yet" })} what="Your items" />);
    expect(drawn(/^We can't load your items right now: our index is still catching up\./)).toEqual(["warning", "alert"]);
    expect(document.body).not.toHaveTextContent(/sales.index|not published/);
  });
});

describe("a write whose account signed in another way meanwhile", () => {
  it.each(["done", "failed"] as const)("tells the new sign-in that it goes on, and not how it %s", async (end) => {
    let settle = () => {};
    function Page() {
      const write = useWrite();
      return (
        <>
          <button onClick={() => void write.run("Confirm in your wallet…", "Issued.", () => new Promise((done, fail) => (settle = () => (end === "done" ? done(null) : fail(new Error("insufficient funds for gas"))))))}>Send</button>
          <WriteStatus state={write.state} />
          <p>{write.busy ? "busy" : "free"}</p>
        </>
      );
    }
    const wallet = fakeWallet();
    const identity = { signer: wallet.address, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] } as ShopWalletHost["identity"];
    const page = (walletKind: "web3" | "managed") => <ShopWalletProvider host={{ identity, walletKind, provider: walletKind === "web3" ? () => wallet : null }}><Page /></ShopWalletProvider>;
    const view = render(page("web3"));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("status")).toHaveTextContent("Confirm in your wallet…");
    view.rerender(page("managed"));
    expect(screen.getByRole("status")).toHaveTextContent("Finishing the last request…");
    expect(screen.getByText("busy")).toBeInTheDocument();
    await act(async () => settle());
    expect(screen.getByText("free")).toBeInTheDocument();
    expect(screen.queryByText(/wallet|Issued/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
