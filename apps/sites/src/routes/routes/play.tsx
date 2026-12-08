import { useEffect } from "react";

import { SAME_ORIGIN_FRAMES } from "../lib/play-framing";
import type { Route } from "./+types/play";

export function meta(_args: Route.MetaArgs) {
  return [
    { title: "Decentraland" },
    {
      name: "description",
      content:
        "Explore Decentraland, a social virtual world. Jump in from your browser: events, games, and places built by the community.",
    },
    { name: "theme-color", content: "#2c1442" },
    { property: "og:title", content: "Decentraland" },
    { property: "og:description", content: "Explore a social virtual world from your browser." },
  ];
}

export function links() {
  return [
    { rel: "icon", type: "image/png", href: "/play/favicon/favicon-96x96.png", sizes: "96x96" },
    { rel: "icon", type: "image/svg+xml", href: "/play/favicon/favicon.svg" },
    { rel: "apple-touch-icon", sizes: "180x180", href: "/play/favicon/apple-touch-icon.png" },
    { rel: "manifest", href: "/play/favicon/site.webmanifest" },
  ];
}

export function headers(): Record<string, string> {
  return { "Cache-Control": "private, no-store", ...SAME_ORIGIN_FRAMES };
}

const SHELL_STYLE = `
html, body { margin: 0; height: 100%; overflow: hidden; background: #54098a; }
body > iframe { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; }
body > p { margin: 40vh 24px 0; color: #fff; font: 16px system-ui, sans-serif; text-align: center; }
`;

export default function PlayShell() {
  useEffect(() => {
    void import("@play/shell/mount").then((m) =>
      m.mountPlayShell({ shopWallet: () => import("@/data/lib/auth/shop-wallet").then((wallet) => wallet.playShopWallet()) }),
    );
  }, []);
  return <style>{SHELL_STYLE}</style>;
}
