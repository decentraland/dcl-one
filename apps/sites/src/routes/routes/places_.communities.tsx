import "@dcl/one-ui/foundations/foundations.css";
import { CommunityCard, GeneralSearch, NavbarCommunities, PlacesMessage, PlacesPage, SearchBar } from "@dcl/one-ui";
import { dehydrate, HydrationBoundary, QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { QUERY_CLIENT_CONFIG } from "@/core/lib/query/defaults";
import { usePageView } from "@/core/lib/telemetry/page-view";
import { communityDirectoryQuery } from "@/data/lib/community/queries";
import SitesLayout from "@/features/components/chrome/SitesLayout";
import { communityHref, membersLabel, thumbnailUrl } from "@/features/social/community/view";

import type { Route } from "./+types/places_.communities";
import styles from "./places_.communities.module.css";

const TITLE = "Communities — Decentraland";

export function meta() {
  return [{ title: TITLE }];
}

export async function loader() {
  const client = new QueryClient(QUERY_CLIENT_CONFIG);
  try {
    // The search field remains usable even when the first list is unavailable.
    await client.prefetchQuery(communityDirectoryQuery(""));
    return { dehydratedState: dehydrate(client) };
  } finally {
    client.clear();
  }
}

export async function clientLoader() {
  return null;
}

export default function CommunityDirectoryRoute({ loaderData }: Route.ComponentProps) {
  return (
    <SitesLayout active="explore" shadeOnScroll>
      <HydrationBoundary state={loaderData?.dehydratedState}>
        <CommunityDirectory />
      </HydrationBoundary>
    </SitesLayout>
  );
}

function useCommunityDirectory(input: string) {
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(input.trim()), 300);
    return () => clearTimeout(timer);
  }, [input]);
  return useQuery(communityDirectoryQuery(search));
}

function CommunityDirectory() {
  usePageView({ name: TITLE });
  const [input, setInput] = useState("");
  const list = useCommunityDirectory(input);
  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;
  const status = list.isPending ? "Loading communities…" : total === 1 ? "1 community" : total ? `${total} communities` : "";
  return (
    <PlacesPage title="Communities" status={status}>
      <section className={styles.directory}>
        <div className={styles.header}>
          <h2 className={styles.heading}>Communities</h2>
          <SearchBar
            className={styles.search}
            label="Search communities"
            placeholder="Search communities"
            appearance="pill"
            leading={<GeneralSearch aria-hidden="true" />}
            value={input}
            onValueChange={setInput}
            onClear={() => setInput("")}
            clearLabel="Clear search"
          />
        </div>
        {list.isError ? (
          <PlacesMessage
            tone="alert"
            message="Communities are unavailable right now."
            action={{ label: "Try again", onClick: () => void list.refetch() }}
          />
        ) : list.isSuccess && !rows.length ? (
          <PlacesMessage message="No communities found." />
        ) : null}
        {list.isPending || rows.length > 0 ? (
          <ul className={styles.grid} aria-label="Communities" aria-busy={list.isPending}>
            {list.isPending &&
              Array.from({ length: 5 }, (_, index) => (
                <li key={index}>
                  <CommunityCard loading loadingLabel="Loading community" />
                </li>
              ))}
            {rows.map((row) => (
              <li key={row.id}>
                <CommunityCard
                  name={row.name}
                  href={communityHref(row.id)}
                  image={thumbnailUrl({ id: row.id, thumbnailUrl: row.thumbnailUrl ?? null })}
                  imageFallback={<NavbarCommunities size={48} aria-hidden="true" />}
                  privacy={row.privacy}
                  description={row.description}
                  ownerName={row.ownerName}
                  membersLabel={membersLabel(row.membersCount)}
                />
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </PlacesPage>
  );
}
