// An email account has no wallet of its own to connect, open or switch: nothing the Shop shows it may name one. This runs
// with every Sites unit test: whatever a test renders for an email account inside the Shop's wallet provider is read as
// it changes, and the test fails on a text that sends it to a wallet.
import type { ComponentProps } from "react";
import { afterEach, beforeEach, vi } from "vitest";

const NAMES_A_WALLET = /web3 wallet|your wallet|wallet pop-?up|needs? a wallet|with (?:a|the) wallet|(?:in|from) the wallet|metamask|connect (?:a|your|the) wallet/i;
const NAMED_BY = ["aria-label", "aria-description", "title", "placeholder"];

let byEmail = false;
let observer: MutationObserver | null = null;
let found = new Set<string>();

/** The text beside an element's blocks, which are read on their own. */
const ownText = (element: Element) => [...element.childNodes].flatMap((node) => (node.nodeType === Node.TEXT_NODE ? [node.textContent] : [])).join(" ");

function read() {
  if (!byEmail) return;
  // Find every direct parent in one scan of this render, including the body.
  const blockParents = new Set<Element | null>(Array.from(document.body.querySelectorAll("p, div, section"), (block) => block.parentElement));
  for (const element of [document.body, ...document.body.querySelectorAll("*")]) {
    const said = [...NAMED_BY.map((name) => element.getAttribute(name)), ...(blockParents.has(element) ? [ownText(element)] : [element.textContent])];
    for (const text of said) if (text && NAMES_A_WALLET.test(text)) found.add(text.replace(/\s+/g, " ").trim());
  }
}

vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => {
  const actual = await original<typeof import("@dcl/one-ui/apps/shop/wallet-account")>();
  const { shopSession } = await import("@dcl/one-ui/apps/shop/session");
  return {
    ...actual,
    ShopWalletProvider: (props: ComponentProps<typeof actual.ShopWalletProvider>) => {
      byEmail = shopSession(props.host).kind === "web2";
      if (byEmail && !observer && typeof document !== "undefined") {
        observer = new MutationObserver(read);
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: NAMED_BY });
      }
      return actual.ShopWalletProvider(props);
    },
  };
});

beforeEach(() => {
  byEmail = false;
  found = new Set();
});

afterEach(() => {
  if (observer) read();
  observer?.disconnect();
  observer = null;
  if (found.size) throw new Error(`An email account was shown a text about a wallet:\n${[...found].map((text) => `- ${text}`).join("\n")}`);
});
