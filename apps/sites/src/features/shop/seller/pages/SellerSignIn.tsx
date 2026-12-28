// from: shop@2d3bf62:app/src/components/EmptyState/{EmptyState.tsx,EmptyState.styles.ts} (the signed-out panel:
//       fill + solid CTA, inside EmptyStateCentered), app/src/assets/empty/signin-empty.svg (vendored in ./assets);
//       marketplace@3bf3662f:webapp/src/components/SignInPage (decentraland-dapps SignInPage over decentraland-ui
//       SignIn: "Get Started", the star wallet, the Connect button)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
import accessibility from "../../ShopAccessibility.module.css";

import { Button, EmptyState, StarWalletIcon } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import signInIllustration from "./assets/signin-empty.svg?url";
import styles from "./SellerSignIn.module.css";
import "./sellerpages.css";

export function ShopSignInPanel({ page, title, body, testId = "shop-signin-gate" }: { page: string; title: string; body: string; testId?: string }) {
  const { host } = useShopWallet();
  return (
    <div className="seller-page">
      <h1 className={accessibility.visuallyHidden}>{page}</h1>
      <EmptyState
        className={styles.gate}
        appearance="shop"
        titleAs="h2"
        variant="screen"
        icon={<img className={styles.art} src={signInIllustration} alt="" />}
        title={title}
        subtitle={body}
        actions={
          host?.onSignIn ? (
            <Button size="md" onClick={() => host.onSignIn?.()}>
              Sign in
            </Button>
          ) : null
        }
        data-testid={testId}
      />
    </div>
  );
}

export function MarketSignIn() {
  const { host } = useShopWallet();
  return (
    <div className="seller-market-signin" data-testid="shop-signin-gate">
      <h1 className="seller-market-signin__header">Get Started</h1>
      <div className="seller-market-signin__wallet">
        <StarWalletIcon />
      </div>
      <p className="seller-market-signin__message">
        You can use the{" "}
        <a href="https://metamask.io" target="_blank" rel="noopener noreferrer">
          MetaMask
        </a>{" "}
        extension or your email account
      </p>
      {host?.onSignIn ? (
        <Button size="md" className={styles.connect} onClick={() => host.onSignIn?.()}>
          Connect
        </Button>
      ) : null}
    </div>
  );
}
