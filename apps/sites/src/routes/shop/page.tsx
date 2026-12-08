
import { useState, type ReactNode } from "react";
import { useLoaderData } from "react-router";

import { SHOP_DEFAULT_TITLE, shopDocumentTitle } from "@web-core/shop-document";
import { primeShopQuery, resetShopQueries } from "@shop/discovery/queryCache";
import type { ShopPageId } from "@shop/route-pages";

import { primeDappsFlags } from "@/data/lib/feature-flags.browser";
import { defaultShopSeo, type ShopPageData, type ShopSeo } from "@/data/lib/shop/pages";

import { absoluteUrl, publicBase, socialMeta, SCHEMA_ORG, SITE_NAME } from "../lib/social-meta";

const primed = new WeakSet<object>();

export function primeShopPageData(data: ShopPageData | null | undefined): void {
  if (!data || primed.has(data)) return;
  primed.add(data);
  if (typeof window === "undefined") resetShopQueries();
  for (const [key, value, at] of data.queries) primeShopQuery(key, value, at);
}

export function ShopPage({ children }: { children: ReactNode }) {
  const data = useLoaderData<ShopPageData | null>();
  useState(() => primeShopPageData(data));
  return <>{children}</>;
}

const NOINDEX: ReadonlySet<ShopPageId> = new Set<ShopPageId>(["event"]);

export function shopTitle(page: ShopPageId, title: string): string {
  return page === "overview" || title === "Shop" ? SHOP_DEFAULT_TITLE : shopDocumentTitle(title);
}

const SHOP_SITE_NAME = "Decentraland Shop";

const PRODUCT: ReadonlySet<ShopPageId> = new Set<ShopPageId>(["itemDetail", "tokenDetail"]);

function shopWebsite(seo: ShopSeo, base: string | undefined): object {
  const decentraland = { name: "Decentraland", url: absoluteUrl(base, "/") };
  return {
    "@context": SCHEMA_ORG,
    "@type": "WebSite",
    name: SHOP_SITE_NAME,
    url: seo.canonical,
    description: seo.description,
    isPartOf: { "@type": "WebSite", ...decentraland },
    publisher: { "@type": "Organization", ...decentraland },
  };
}

export function shopMeta(page: ShopPageId) {
  return ({ loaderData, matches }: { loaderData?: unknown; matches?: Parameters<typeof publicBase>[0] }) => {
    const seo = (loaderData as ShopPageData | null | undefined)?.seo ?? defaultShopSeo(page);
    const noindex = seo.noindex || NOINDEX.has(page);
    const product = PRODUCT.has(page);
    return socialMeta({
      title: shopTitle(page, seo.title),
      description: seo.description,
      image: seo.image,
      smallImage: !seo.largeImage,
      url: noindex ? undefined : seo.canonical,
      type: product ? "product" : "website",
      siteName: product ? SITE_NAME : SHOP_SITE_NAME,
      noindex,
      jsonLd: page === "overview" && !noindex && seo.canonical ? [shopWebsite(seo, publicBase(matches ?? []))] : undefined,
      extra: [{ property: "og:locale", content: "en_US" }],
    });
  };
}

export function shopHeaders({ loaderHeaders, parentHeaders }: { loaderHeaders: Headers; parentHeaders: Headers }): Headers {
  const headers = new Headers(parentHeaders);
  headers.set("Cache-Control", loaderHeaders.get("Cache-Control") ?? "private, no-store");
  return headers;
}

export async function shopClientLoader(): Promise<null> {
  await primeDappsFlags();
  return null;
}
