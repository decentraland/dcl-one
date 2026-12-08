import type {
  BlogArticle,
  SitesBlogCard as BlogCard,
  BlogCategory,
  BlogNotFoundKind,
  BlogRelatedCard,
} from "@dcl/one-ui";

export type BlogMissing = { state: "not-found"; kind: BlogNotFoundKind } | { state: "unavailable" };

export type BlogListKind = "home" | "category" | "author" | "search";

export type BlogListData = {
  state: "ok";
  kind: BlogListKind;
  viewKey: string | null;
  title: string;
  subtitle: string;
  activeCategory: string | null;
  authorSlug: string | null;
  query: string;
  posts: BlogCard[];
  total: number;
  nextHref: string | null;
  emptyText: string;
  categories: BlogCategory[];
};

export type BlogPostData = {
  state: "ok";
  post: BlogArticle;
  publishedDate: string;
  related: BlogRelatedCard[] | null;
  shareUrl: string;
  categories: BlogCategory[];
};

export type BlogListPayload = BlogListData | BlogMissing;
export type BlogPostPayload = BlogPostData | BlogMissing;
