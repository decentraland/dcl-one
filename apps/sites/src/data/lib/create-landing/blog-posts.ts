import { queryOptions } from "@tanstack/react-query";

export const LATEST_POSTS = 3;

export type BlogPostSummary = {
  id: string;
  title: string;
  url: string;
  publishedDate: string;
  image: { url: string; width: number; height: number } | null;
  category: { slug: string; title: string; url: string };
};

export async function fetchLatestPosts(signal?: AbortSignal): Promise<BlogPostSummary[] | null> {
  const res = await fetch("/create/latest-posts", { signal, headers: { accept: "application/json" } });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const body = (await res.json()) as unknown;
  return Array.isArray(body) ? (body as BlogPostSummary[]) : null;
}

export const latestPostsQuery = () =>
  queryOptions({
    queryKey: ["blog", "latest"] as const,
    queryFn: ({ signal }) => fetchLatestPosts(signal),
    staleTime: 60_000,
  });
