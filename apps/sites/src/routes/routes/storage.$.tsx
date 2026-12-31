import "@dcl/one-ui/foundations/foundations.css";
import { redirect, useLocation } from "react-router";

import { useAuth } from "@/data/lib/auth/context";
import { readWallet } from "@/data/lib/auth/wallet-cookie";
import { loginPath } from "@/features/auth/login/redirect";
import SitesLayout from "@/features/components/chrome/SitesLayout";
import { Storage } from "@/features/storage/Storage";

import type { Route } from "./+types/storage.$";

// `url` is the page's address. On a client navigation `request.url` ends in `.data` instead.
export function loader({ request, url }: Route.LoaderArgs) {
  if (!/^\/storage(?:\/(?:select|scene|env|players(?:\/0x[\da-fA-F]{40})?))?\/?$/.test(url.pathname)) {
    throw new Response("Page not found", { status: 404 });
  }
  if (!readWallet(request)) throw redirect(loginPath(url.pathname + url.search), { headers: headers() });
  return null;
}

export const headers = () => ({ "Cache-Control": "private, no-store" });
export const meta = () => [{ title: "Scene Storage | Decentraland" }, { name: "robots", content: "noindex" }];

export default function StorageRoute() {
  const { identity } = useAuth();
  const { pathname, search } = useLocation();
  return <SitesLayout active="create">
    <Storage key={JSON.stringify([identity?.signer, pathname, search])} identity={identity} />
  </SitesLayout>;
}
