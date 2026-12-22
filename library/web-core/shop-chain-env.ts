/** Test and development hosts can override Shop configuration from the page. */
export function pageOverride<T>(name: string): T | undefined {
  if (import.meta.env?.DEV !== true || typeof window === "undefined") return undefined;
  return (window as unknown as Record<string, T | undefined>)[name];
}

export function parseShopChainId(value: string | undefined): number | undefined {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Both hosts read the same deployment settings. A chain override replaces the whole build pair. */
export function runtimeShopConfig(chain: string | undefined, manager: string | undefined) {
  if (chain === "") chain = undefined;
  if (manager === "") manager = undefined;
  if (chain === undefined && manager === undefined) return undefined;
  if (chain !== "137" && chain !== "80002") {
    throw new Error("SHOP_CHAIN_ID must specify Polygon (137) or Amoy (80002)");
  }
  if (manager !== undefined && (typeof manager !== "string" || !ADDRESS.test(manager) || /^0x0{40}$/.test(manager))) {
    throw new Error("SHOP_CREDITS_MANAGER must be a nonzero 20-byte hex address");
  }
  return { shopChainId: chain, shopCreditsManager: manager?.toLowerCase() };
}

export function deploymentShopConfig() {
  if (typeof window !== "undefined") {
    // Standalone hosts such as Creator Hub do not declare the Sites document globals.
    const config = (window as { __DCL_PUBLIC__?: { shopChainId?: string; shopCreditsManager?: string } }).__DCL_PUBLIC__;
    return runtimeShopConfig(config?.shopChainId, config?.shopCreditsManager);
  }
  // Server rendering runs before the document has published the root loader's settings.
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return runtimeShopConfig(env?.SHOP_CHAIN_ID, env?.SHOP_CREDITS_MANAGER);
}

/** A null override selects the registry entry for the requested chain. */
export function configuredCreditsManager(chainId: number): string | null {
  const runtime = deploymentShopConfig();
  if (runtime) return Number(runtime.shopChainId) === chainId ? runtime.shopCreditsManager ?? null : null;
  return buildCreditsManager(chainId);
}

export function buildCreditsManager(chainId: number): string | null {
  const value = import.meta.env?.VITE_SHOP_CREDITS_MANAGER?.trim();
  if (!value || !ADDRESS.test(value)) return null;
  return parseShopChainId(import.meta.env?.VITE_SHOP_CHAIN_ID) === chainId ? value.toLowerCase() : null;
}

export function shopChainEnvironment() {
  const runtime = deploymentShopConfig();
  const chains = pageOverride<{ settlementChainId?: number; ethereumChainId?: number }>("__SHOP_CHAIN__");
  const landChain = pageOverride<unknown>("__SHOP_ETHEREUM_CHAIN_ID__");
  return {
    settlementChainId: chains?.settlementChainId ?? parseShopChainId(runtime?.shopChainId ?? import.meta.env?.VITE_SHOP_CHAIN_ID),
    ethereumChainId: chains?.ethereumChainId ?? parseShopChainId(import.meta.env?.VITE_SHOP_ETHEREUM_CHAIN_ID),
    landChainId: typeof landChain === "number" ? landChain : undefined,
  };
}
