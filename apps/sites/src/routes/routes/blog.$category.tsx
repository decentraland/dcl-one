import { BlogIndexView } from "@/pages/blog/BlogIndexView";
import { loadBlogCategory } from "@/data/lib/blog/pages";
import "@dcl/one-ui/foundations/foundations.css";

import type { AgentMarkdownHandle } from "@/data/lib/agent/markdown";
import { blogHeaders, blogListMeta, blogResponse } from "../lib/blog";

import type { Route } from "./+types/blog.$category";

// `/blog/search` and `/blog/author/*` are static routes and win over this one, so no CMS category can use the slugs
// `search` or `author` (RESERVED_CATEGORY_SLUGS in data/lib/blog/cms.ts). A slug that is no category is looked up as a
// post, for `/blog/<post-slug>` links that predate categories.
export const handle = { agentMarkdown: "blogIndex" } satisfies AgentMarkdownHandle;

export const headers = blogHeaders;

export function loader({ request, context, params }: Route.LoaderArgs) {
  return blogResponse(request, context, loadBlogCategory(request, params.category));
}

export function meta({ loaderData }: Route.MetaArgs) {
  return blogListMeta(loaderData);
}

export default function BlogCategoryRoute({ loaderData }: Route.ComponentProps) {
  return <BlogIndexView {...loaderData} />;
}
