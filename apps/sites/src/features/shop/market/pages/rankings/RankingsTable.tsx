// from: marketplace@3bf3662f:webapp/src/components/RankingsTable/{RankingsTable.tsx,utils.ts} (the rankings, their
//       columns, the #rankings- link), the translations under home_page.analytics.rankings (locales/en.json).
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// The top five over a period. This reads them and builds the columns; ShopRankings (library/ui/apps/shop) draws the page.

import {
  cardRarity,
  ChromeLink,
  EmptyState,
  ManaAmount,
  RarityTag,
  ShopRankingsColumnName,
  ShopRankingsItem,
  ShopRankingsMember,
  ShopRankingsView,
  Table,
  useMediaQuery,
  type ShopRankingsFilter,
  type TableColumn,
} from "@dcl/one-ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { fetchProfile, profileFaceUrl } from "@web-core/catalyst/profile";
import { useManaRate } from "../../../credits/hooks";
import { formatMana, formatUsd, manaUsdCentsCeil, parseManaWei } from "@shop/model/money";
import { shopPath } from "@shop/route-pages";
import { fetchRankings, type AnalyticsTimeframe, type CollectorRank, type CreatorRank, type ItemRank, type RankingEntity, type RankingsSortBy } from "@shop/market/lib/api";
import type { CatalogItem } from "@catalyst-api/market/CatalogItem";
import { toFavoriteItem, type FavoriteItem } from "@shop/market/lib/catalog";
import { LoadFailure, Loading } from "../../components/kit";
import styles from "./RankingsTable.module.css";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

const RANKINGS: { value: RankingEntity; label: string }[] = [
  { value: "wearables", label: "Wearables" },
  { value: "emotes", label: "Emotes" },
  { value: "creators", label: "Creators" },
  { value: "collectors", label: "Collectors" },
];
const ENTITIES = RANKINGS.map((r) => r.value);
const TIMEFRAMES: { value: AnalyticsTimeframe; label: string }[] = [
  { value: "week", label: "7 days" },
  { value: "month", label: "30 days" },
  { value: "all", label: "All time" },
];
/** A period only a link can ask for (#rankings-creators-day-…): offered while the page was opened with it. */
const DAY: (typeof TIMEFRAMES)[number] = { value: "day", label: "1 day" };
const SORTS: { value: RankingsSortBy; label: string }[] = [
  { value: "most_volume", label: "Volume (MANA)" },
  { value: "most_sales", label: "Items (quantity)" },
];
const WEARABLE_CATEGORIES: Record<string, string> = {
  eyebrows: "Eyebrows", eyes: "Eyes", facial_hair: "Facial Hair", hair: "Hair", body_shape: "Body Shape", mouth: "Mouth",
  upper_body: "Upper Body", lower_body: "Lower Body", feet: "Feet", earring: "Earring", eyewear: "Eyewear", hat: "Hat",
  helmet: "Helmet", mask: "Mask", tiara: "Tiara", top_head: "Top Head", skin: "Skin", hands_wear: "Handwear",
};
const EMOTE_CATEGORIES: Record<string, string> = {
  dance: "Dance", stunt: "Stunt", greetings: "Greetings", fun: "Fun", poses: "Poses", reactions: "Reactions", horror: "Horror", miscellaneous: "Miscellaneous",
};
const RARITIES: Record<string, string> = {
  unique: "Unique", mythic: "Mythic", exotic: "Exotic", legendary: "Legendary", epic: "Epic", rare: "Rare", uncommon: "Uncommon", common: "Common",
};
/** Base is the avatar's own wearables: never sold, so no filter offers it. */
const RARITY_LABEL: Record<string, string> = { ...RARITIES, base: "Base" };
const ALL = "all";
const TABS_PREFIX = "#rankings-";

type Filters = { sortBy: RankingsSortBy; category?: string; rarity?: string };

export function parseRankingsHash(hash: string): { entity: RankingEntity; timeframe: AnalyticsTimeframe; sortBy: RankingsSortBy } | null {
  if (!hash.includes(TABS_PREFIX)) return null;
  const [, entity, timeframe, ...rest] = hash.slice(hash.indexOf(TABS_PREFIX)).split("-");
  const sortBy = rest.join("-");
  const e = ENTITIES.includes(entity as RankingEntity) ? (entity as RankingEntity) : "wearables";
  const tf = (["day", "week", "month", "all"] as string[]).includes(timeframe ?? "") ? (timeframe as AnalyticsTimeframe) : "week";
  const s = SORTS.some((o) => o.value === sortBy) ? (sortBy as RankingsSortBy) : "most_volume";
  return { entity: e, timeframe: tf, sortBy: s };
}

/** A volume in MANA and, under it, what it is worth in dollars while the rate is known. */
function Volume({ wei, network = "polygon" }: { wei: string; network?: "polygon" | "ethereum" }) {
  const rate = useManaRate().data;
  const mana = parseManaWei(wei);
  const cents = mana !== null && rate ? manaUsdCentsCeil(mana, rate) : null;
  return (
    <span className={styles.volume}>
      <ManaAmount amount={mana === null ? "—" : formatMana(mana, { group: true, decimals: 2 })} network={network} iconSize={16} />
      {cents === null ? null : <span className={styles.worth}>{formatUsd(cents)}</span>}
    </span>
  );
}

function useProfileName(address: string) {
  const q = useQuery({ queryKey: ["profile", address.toLowerCase()], queryFn: () => fetchProfile(address), retry: false, staleTime: 5 * 60_000 });
  return { name: q.data?.name || address.slice(0, 6), face: profileFaceUrl(q.data ?? null) ?? undefined };
}

function Member({ address, detail }: { address: string; detail?: string[] }) {
  const { name, face } = useProfileName(address);
  return <ShopRankingsMember name={name} href={shopPath("account", { address })} address={address} picture={face} detail={detail} LinkComponent={ChromeLink} />;
}

function Item({ item, detail }: { item: RankedItem; detail?: string[] }) {
  const { name } = useProfileName(item.creator);
  return (
    <ShopRankingsItem
      name={item.name}
      href={shopPath("itemDetail", { contractAddress: item.contractAddress, itemId: item.itemId })}
      creator={{ name, href: shopPath("account", { address: item.creator }) }}
      image={item.thumbnail}
      rarity={cardRarity(item.rarity)}
      detail={detail}
      LinkComponent={ChromeLink}
    />
  );
}

function Rarity({ rarity }: { rarity: string }) {
  const known = cardRarity(rarity);
  return known ? <RarityTag rarity={known} label={RARITY_LABEL[known] ?? rarity} /> : <>{rarity}</>;
}

function categoryText(item: RankedItem): string {
  if (item.wearableCategory) return WEARABLE_CATEGORIES[item.wearableCategory] ?? item.wearableCategory;
  if (item.emoteCategory) return EMOTE_CATEGORIES[item.emoteCategory] ?? item.emoteCategory;
  return "";
}

type RankedItem = FavoriteItem & { wearableCategory?: string; emoteCategory?: string };
type ItemRow = { rank: ItemRank; item: RankedItem };

function dataCategory(data: Record<string, unknown> | undefined, key: "wearable" | "emote"): string | undefined {
  const d = data?.[key];
  const c = d && typeof d === "object" ? (d as { category?: unknown }).category : undefined;
  return typeof c === "string" && c ? c : undefined;
}

async function fetchRankedItems(ids: string[]): Promise<RankedItem[]> {
  if (ids.length === 0) return [];
  const rows = (await shopClient().catalog.items<{ data?: CatalogItem[] }>({ id: ids, first: ids.length })).data ?? [];
  return rows.map((row) => ({ ...toFavoriteItem(row), wearableCategory: dataCategory(row.data, "wearable"), emoteCategory: dataCategory(row.data, "emote") }));
}

/** "1 collection", "12 collections": a count with its noun, for a phone's line under a name. */
const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const tip = (name: string, text: string) => <ShopRankingsColumnName tip={text}>{name}</ShopRankingsColumnName>;

/** A ranking's columns. A phone keeps who it is and the volume; the rest goes in a line under the name. */
function itemColumns(emotes: boolean, mobile: boolean): TableColumn<ItemRow>[] {
  const kind = emotes ? "Emote" : "Wearable";
  const volume: TableColumn<ItemRow> = {
    id: "volume",
    header: tip(mobile ? "Volume" : "Total Volume", "Includes both primary and secondary sales."),
    cell: ({ item, rank }) => <Volume wei={rank.volume} network={item.chainId === 1 || item.chainId === 11155111 ? "ethereum" : "polygon"} />,
    align: "end",
  };
  if (mobile)
    return [
      { id: "item", header: kind, cell: ({ item, rank }) => <Item item={item} detail={[RARITY_LABEL[item.rarity.toLowerCase()], categoryText(item), `${rank.sales} sold`].filter((part): part is string => !!part)} />, rowHeader: true },
      volume,
    ];
  return [
    { id: "item", header: kind, cell: ({ item }) => <Item item={item} />, rowHeader: true },
    { id: "category", header: "Category", cell: ({ item }) => categoryText(item) },
    { id: "rarity", header: "Rarity", cell: ({ item }) => <Rarity rarity={item.rarity} /> },
    { id: "sold", header: `${kind}s sold`, cell: ({ rank }) => rank.sales, align: "end" },
    volume,
  ];
}

function creatorColumns(mobile: boolean): TableColumn<CreatorRank>[] {
  const volume: TableColumn<CreatorRank> = { id: "volume", header: tip(mobile ? "Volume" : "Total Volume of Sales", "Includes only primary sales."), cell: (c) => <Volume wei={c.earned} />, align: "end" };
  if (mobile)
    return [
      { id: "creator", header: "Creator", cell: (c) => <Member address={c.id} detail={[count(c.collections, "collection", "collections"), `${c.sales} sold`, count(c.uniqueCollectors, "collector", "collectors")]} />, rowHeader: true },
      volume,
    ];
  return [
    { id: "creator", header: "Creator", cell: (c) => <Member address={c.id} />, rowHeader: true },
    { id: "collections", header: "Collections", cell: (c) => c.collections, align: "end" },
    { id: "sold", header: "Items sold", cell: (c) => c.sales, align: "end" },
    { id: "collectors", header: tip("Unique collectors", "Number of users who own at least 1 item from the Creator."), cell: (c) => c.uniqueCollectors, align: "end" },
    volume,
  ];
}

function collectorColumns(mobile: boolean): TableColumn<CollectorRank>[] {
  const spent: TableColumn<CollectorRank> = { id: "spent", header: tip(mobile ? "Spent" : "Total Spent", "Total amount of MANA spent in both primary and secondary markets."), cell: (c) => <Volume wei={c.spent} />, align: "end" };
  if (mobile)
    return [
      { id: "collector", header: "Collector", cell: (c) => <Member address={c.id} detail={[`${c.purchases} bought`, count(c.creatorsSupported, "creator", "creators"), `${c.uniqueAndMythicItems} Mythic/Unique`]} />, rowHeader: true },
      spent,
    ];
  return [
    { id: "collector", header: "Collector", cell: (c) => <Member address={c.id} />, rowHeader: true },
    { id: "bought", header: "Items Bought", cell: (c) => c.purchases, align: "end" },
    { id: "creators", header: tip("Creators Supported", "Number of Creators the user bought at least 1 item from."), cell: (c) => c.creatorsSupported, align: "end" },
    { id: "top", header: tip("Mythic/Unique items Bought", "Number of Mythic or Unique items the user has bought."), cell: (c) => c.uniqueAndMythicItems, align: "end" },
    spent,
  ];
}

type RankingsData = { kind: "items"; rows: ItemRow[] } | { kind: "creators"; rows: CreatorRank[] } | { kind: "collectors"; rows: CollectorRank[] };

async function loadRankings(entity: RankingEntity, timeframe: AnalyticsTimeframe, filters: Filters): Promise<RankingsData> {
  const rows = await fetchRankings(shopClient(), entity, timeframe, { ...filters, first: 5 });
  if (entity === "creators") return { kind: "creators", rows: rows as CreatorRank[] };
  if (entity === "collectors") return { kind: "collectors", rows: rows as CollectorRank[] };
  const items = (rows as ItemRank[]).filter((r) => /^\d+$/.test(r.id.split("-")[1] ?? ""));
  const catalog = await fetchRankedItems(items.map((r) => r.id)).catch(() => [] as RankedItem[]);
  const byKey = new Map(catalog.map((c) => [c.key, c]));
  return { kind: "items", rows: items.flatMap((rank) => { const item = byKey.get(rank.id.toLowerCase()); return item ? [{ rank, item }] : []; }) };
}

export default function RankingsTable() {
  const location = useLocation();
  const navigate = useNavigate();
  const mobile = useMediaQuery("(max-width: 767px)");
  const [entity, setEntity] = useState<RankingEntity>("wearables");
  const [timeframe, setTimeframe] = useState<AnalyticsTimeframe>("week");
  const [byDay, setByDay] = useState(false);
  const [filters, setFilters] = useState<Filters>({ sortBy: "most_volume" });
  const sectionRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const parsed = parseRankingsHash(location.hash);
    if (!parsed) return;
    setEntity(parsed.entity);
    setTimeframe(parsed.timeframe);
    setByDay(parsed.timeframe === DAY.value);
    setFilters({ sortBy: parsed.sortBy });
    sectionRef.current?.scrollIntoView?.({ behavior: "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const query = useQuery({
    queryKey: ["rankings", entity, timeframe, filters.sortBy, filters.category ?? ALL, filters.rarity ?? ALL],
    queryFn: () => loadRankings(entity, timeframe, filters),
  });

  const setHash = (e: RankingEntity, tf: AnalyticsTimeframe, sortBy: RankingsSortBy) =>
    navigate({ pathname: location.pathname, search: location.search, hash: `${TABS_PREFIX}${e}-${tf}-${sortBy}` }, { replace: true, preventScrollReset: true });

  const onTab = (e: RankingEntity) => {
    // Home or End on the open ranking chooses it again: its filters stay.
    if (e === entity) return;
    setEntity(e);
    setFilters({ sortBy: filters.sortBy });
    setHash(e, timeframe, filters.sortBy);
  };
  const onTimeframe = (tf: AnalyticsTimeframe) => {
    if (tf === timeframe) return;
    setTimeframe(tf);
    setHash(entity, tf, filters.sortBy);
  };
  const onSort = (v: string) => {
    const sortBy = v as RankingsSortBy;
    setFilters({ ...filters, sortBy });
    setHash(entity, timeframe, sortBy);
  };
  const onClear = () => {
    setFilters({ sortBy: "most_volume" });
    setHash(entity, timeframe, "most_volume");
  };
  const onFilter = (name: "category" | "rarity") => (v: string) => setFilters({ ...filters, [name]: v === ALL ? undefined : v });

  const isItems = entity === "wearables" || entity === "emotes";
  const choices = (all: string, options: Record<string, string>) => [{ value: ALL, label: all }, ...Object.entries(options).map(([value, label]) => ({ value, label }))];
  const shownFilters: ShopRankingsFilter[] = [
    ...(isItems
      ? [
          { label: "Category", value: filters.category ?? ALL, options: choices("All", entity === "emotes" ? EMOTE_CATEGORIES : WEARABLE_CATEGORIES), onChange: onFilter("category") },
          { label: "Rarity", value: filters.rarity ?? ALL, options: choices("All", RARITIES), onChange: onFilter("rarity") },
        ]
      : []),
    { label: "Sort by", value: filters.sortBy, options: SORTS, onChange: onSort },
  ];

  const rows = () => {
    if (query.isPending) return <Loading label="Loading rankings…" />;
    if (query.isError) return <LoadFailure error={query.error} what="Rankings" onRetry={() => void query.refetch()} />;
    const data = query.data;
    const label = `Top ${RANKINGS.find((r) => r.value === entity)!.label}`;
    const empty = (
      <EmptyState
        data-testid="shop-empty"
        title="No results found for these filters"
        subtitle="Clear the filters or choose different ones."
        actions={[{ label: "Clear filters", onClick: onClear }]}
      />
    );
    if (data.kind === "items") return <Table label={label} columns={itemColumns(entity === "emotes", mobile)} rows={data.rows} rowKey={(r) => r.rank.id} empty={empty} />;
    if (data.kind === "creators") return <Table label={label} columns={creatorColumns(mobile)} rows={data.rows} rowKey={(r) => r.id} empty={empty} />;
    return <Table label={label} columns={collectorColumns(mobile)} rows={data.rows} rowKey={(r) => r.id} empty={empty} />;
  };

  return (
    <ShopRankingsView
      sectionRef={sectionRef}
      rankings={RANKINGS}
      ranking={entity}
      onRanking={onTab}
      periods={byDay ? [DAY, ...TIMEFRAMES] : TIMEFRAMES}
      period={timeframe}
      onPeriod={onTimeframe}
      filters={shownFilters}
    >
      {rows()}
    </ShopRankingsView>
  );
}
