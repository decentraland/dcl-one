import { evmAddress } from "@shop/model/address";
import { itemAsset } from "@shop/model/asset";
import { CHAIN } from "@shop/model/chain";

export const SIGNED_OUT = "function(){return null}";

const collection = evmAddress("0x000000000000000000000000000000000000c011");

export const picture = (n: number) => `https://example.test/${n}.png`;

export const hat = (n: number, pictured = true) => ({
  asset: itemAsset(CHAIN.POLYGON, collection, BigInt(n)),
  listing: { acquisition: "store" as const },
  display: { name: `Hat ${n}`, ...(pictured ? { thumbnail: picture(n) } : {}) },
});

export const preloads = () => [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="preload"][as="image"]')];

export const preloaded = () => preloads().map((link) => link.getAttribute("href"));
