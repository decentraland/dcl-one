// from: shop@94584a5c:app/src/store/favorites.ts
// Favorites have two homes. Signed in: the favorites service is the source of truth (synced across
// devices and with the old Marketplace); a toggle is optimistic and rolls back on failure. Signed out:
// localStorage, so a heart works before signing in. `reloadFor` swaps the mode at every session
// boundary, and a hydrate re-applies the toggles made while it was in flight so it never rewinds them.
// zustand is replaced by useSyncExternalStore, as the foundation's cart store did.

import { useSyncExternalStore } from "react";

import { type ShopClient } from "@shop/api/shop";
import { fetchCatalogByIds, type FavoriteItem } from "@shop/market/lib/catalog";
import { favoriteKey, fetchFavoriteIds, setFavorite } from "@shop/market/lib/favorites";
import { shopClient } from "@play/shop/api";
import { reportFavoriteChanged, reportFavoritePressed } from "../lib/funnelEvents";

const BASE_KEY = "shop-favorites";

export type FavoritesState = { items: Record<string, FavoriteItem>; status: "ready" | "loading" | "error"; account: string | null; error: unknown };

type Items = FavoritesState["items"];

function loadLocal(): Items {
  try {
    const raw = localStorage.getItem(BASE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object") return {};
    const envelope = parsed as { state?: { items?: Items } };
    const items = (envelope.state?.items ?? parsed) as Items;
    const out: Items = {};
    for (const item of Object.values(items)) {
      const key = favoriteKey(item);
      if (key) out[key] = { ...item, key };
    }
    return out;
  } catch {
    return {};
  }
}

function saveLocal(items: Items): void {
  try {
    localStorage.setItem(BASE_KEY, JSON.stringify(items));
  } catch {
    // Best effort: favorites still work for this session.
  }
}

export function createFavoritesStore(getClient: () => ShopClient = shopClient) {
  let state: FavoritesState = { items: typeof localStorage !== "undefined" ? loadLocal() : {}, status: "ready", account: null, error: null };
  const listeners = new Set<() => void>();
  let epoch = 0;
  let toggleSeq = 0;
  /** A sign-in's number: the same account signed in again is another one. */
  let session = 0;
  /** The changes the list hasn't been read since, each with what it replaced (`before`), to take it back. */
  const recent = new Map<string, { item: FavoriteItem; faved: boolean; seq: number; before: FavoriteItem | undefined }>();
  const generation = new Map<string, number>();

  const set = (next: Partial<FavoritesState>) => {
    state = { ...state, ...next };
    for (const l of listeners) l();
  };

  async function hydrate(): Promise<void> {
    const started = ++epoch;
    const seqAtStart = toggleSeq;
    set({ items: {}, status: "loading", error: null });
    try {
      const ids = await fetchFavoriteIds(getClient());
      const catalog = await fetchCatalogByIds(ids, getClient());
      if (epoch !== started) return;
      const items: Items = {};
      for (const item of catalog) items[item.key] = item;
      for (const [key, toggled] of recent) {
        if (toggled.seq <= seqAtStart) {
          recent.delete(key);
          continue;
        }
        toggled.before = items[key];
        if (toggled.faved) items[key] = toggled.item;
        else delete items[key];
      }
      set({ items, status: "ready" });
    } catch (error) {
      if (epoch !== started) return;
      set({ status: "error", error });
    }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Swap modes on a session boundary: server-backed for an account, the local bucket otherwise. */
    reloadFor(account: string | null) {
      const next = account?.toLowerCase() ?? null;
      if (next === state.account && state.status !== "error") return;
      if (next !== state.account) session++;
      epoch++;
      recent.clear();
      if (!next) {
        set({ account: null, items: loadLocal(), status: "ready", error: null });
        return;
      }
      set({ account: next });
      void hydrate();
    },
    retry() {
      if (state.account) void hydrate();
    },
    isFavorite(key: string | null) {
      return !!key && !!state.items[key];
    },
    /** Saves the item, or removes it when it is saved. Signed in, it answers false when the service refused. `source`: where it was pressed. */
    toggle(item: FavoriteItem, source?: string): Promise<boolean> | undefined {
      const key = favoriteKey(item);
      if (!key) return;
      const before = state.items[key];
      const was = !!before;
      const items = { ...state.items };
      if (was) delete items[key];
      else items[key] = item;
      set({ items, error: null });
      // On the press, signed in or not: the service's answer is reported apart (`Pick Item`, `Unpick Item`).
      void reportFavoritePressed({ itemId: item.itemId ?? null, contract: item.contractAddress, priceCredits: item.priceCredits ?? null, category: item.category ?? null, isSmart: item.isSmart ?? null, isPrimary: true, size: Object.keys(items).length, source }, !was);
      if (!state.account) {
        saveLocal(items);
        return;
      }
      const gen = (generation.get(key) ?? 0) + 1;
      generation.set(key, gen);
      const seq = ++toggleSeq;
      recent.set(key, { item, faved: !was, seq, before });
      const from = session;
      return setFavorite(getClient(), key, !was).then(() => {
        void reportFavoriteChanged(key, !was);
        return true;
      }, error => {
        // A later press, or another sign-in, has the say by now.
        if (session !== from || generation.get(key) !== gen) return true;
        // Taken back only while it is still on top of the list: one read since then stands as the service gave it.
        const change = recent.get(key);
        if (change?.seq === seq) {
          recent.delete(key);
          const rolled = { ...state.items };
          if (change.before) rolled[key] = change.before;
          else delete rolled[key];
          set({ items: rolled, error });
        }
        return false;
      });
    },
  };
}

export type FavoritesStore = ReturnType<typeof createFavoritesStore>;

export const shopFavorites = createFavoritesStore();

export function useFavorites(store: FavoritesStore = shopFavorites): FavoritesState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
