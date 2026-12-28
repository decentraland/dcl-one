import { afterEach, describe, expect, it, vi } from "vitest";
import { configuredCreditsManager, runtimeShopConfig, shopChainEnvironment } from "./shop-chain-env";

const polygon = `0x${"11".repeat(20)}`;
const amoy = `0x${"aB".repeat(20)}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete window.__DCL_PUBLIC__;
});

describe("Shop settlement deployment", () => {
  it("selects the runtime pair over the compiled pair on the page", () => {
    vi.stubEnv("VITE_SHOP_CHAIN_ID", "137");
    vi.stubEnv("VITE_SHOP_CREDITS_MANAGER", polygon);
    window.__DCL_PUBLIC__ = { shopChainId: "80002", shopCreditsManager: amoy };
    expect(shopChainEnvironment().settlementChainId).toBe(80002);
    expect(configuredCreditsManager(80002)).toBe(amoy.toLowerCase());
    expect(configuredCreditsManager(137)).toBeNull();
  });

  it("uses the same deployment during server rendering", () => {
    vi.stubGlobal("window", undefined);
    vi.stubEnv("SHOP_CHAIN_ID", "137");
    vi.stubEnv("SHOP_CREDITS_MANAGER", polygon);
    vi.stubEnv("VITE_SHOP_CHAIN_ID", "80002");
    expect(shopChainEnvironment().settlementChainId).toBe(137);
    expect(configuredCreditsManager(137)).toBe(polygon);
  });

  it("keeps the compiled pair when the host omits both settings", () => {
    vi.stubEnv("VITE_SHOP_CHAIN_ID", "137");
    vi.stubEnv("VITE_SHOP_CREDITS_MANAGER", polygon);
    window.__DCL_PUBLIC__ = {};
    expect(shopChainEnvironment().settlementChainId).toBe(137);
    expect(configuredCreditsManager(137)).toBe(polygon);
  });

  it("uses the chain registry for a runtime chain without a manager", () => {
    vi.stubEnv("VITE_SHOP_CHAIN_ID", "137");
    vi.stubEnv("VITE_SHOP_CREDITS_MANAGER", polygon);
    window.__DCL_PUBLIC__ = { shopChainId: "137" };
    expect(configuredCreditsManager(137)).toBeNull();
  });

  it("treats an empty setting as absent without inheriting a manager across pairs", () => {
    expect(runtimeShopConfig("", "")).toBeUndefined();
    expect(runtimeShopConfig("80002", "")).toEqual({ shopChainId: "80002" });
    expect(() => runtimeShopConfig("", polygon)).toThrow("SHOP_CHAIN_ID");
  });

  it.each([" ", "0", "1", "11155111", "0x89", "137.0", "1e2", " 137"])("rejects unsupported chain %j", (id) => {
    expect(() => runtimeShopConfig(id, undefined)).toThrow("SHOP_CHAIN_ID");
  });

  it("requires a deployment chain for an override address", () => {
    expect(() => runtimeShopConfig(undefined, polygon)).toThrow("SHOP_CHAIN_ID");
  });

  it.each([" ", "0x1234", `0x${"00".repeat(20)}`, `${amoy}a`])("refuses invalid manager %j before checkout", (manager) => {
    window.__DCL_PUBLIC__ = { shopChainId: "137", shopCreditsManager: manager };
    expect(() => configuredCreditsManager(137)).toThrow("SHOP_CREDITS_MANAGER");
  });
});
