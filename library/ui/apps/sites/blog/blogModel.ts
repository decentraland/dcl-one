export type BlogCategory = { slug: string; title: string }

export type BlogImage = { url: string; width: number; height: number; alt: string }

export type BlogAuthor = {
  slug: string
  name: string
  image: string
}

export type BlogCard = {
  slug: string
  title: string
  description: string
  publishedAt: string
  readMinutes: number
  category: BlogCategory
  author: BlogAuthor
  image: BlogImage | null
  hue: number
}

export type BlogRelatedCard = Pick<
  BlogCard,
  'slug' | 'title' | 'publishedAt' | 'category' | 'image' | 'hue'
>

export type BlogRichTextNode = {
  nodeType: string
  data?: Record<string, unknown>
  content?: BlogRichTextNode[]
  value?: string
  marks?: { type: string }[]
}

export type BlogArticle = BlogCard & {
  body: BlogRichTextNode | null
  assets: Readonly<Record<string, BlogImage>>
}

export const BLOG_HOME = '/blog'
export const BLOG_SEARCH = '/blog/search'

export const BLOG_SEARCH_SUGGESTIONS_API = '/api/blog/search'
export const BLOG_SEARCH_SUGGESTIONS_LIMIT = 4

export type BlogSearchSuggestion = Pick<
  BlogCard,
  'slug' | 'title' | 'description' | 'image' | 'hue'
> & {
  href: string
}

export type BlogSearchSuggestions = {
  query: string
  posts: BlogSearchSuggestion[]
  total: number
}

export const BLOG_QUERY_MAX = 200
export const BLOG_QUERY_MIN = 3

const segment = encodeURIComponent

export const blogPostHref = (categorySlug: string, slug: string) =>
  `${BLOG_HOME}/${segment(categorySlug)}/${segment(slug)}`

export const blogCategoryHref = (slug: string) =>
  slug ? `${BLOG_HOME}/${segment(slug)}` : BLOG_HOME

export const blogAuthorHref = (slug: string) => `${BLOG_HOME}/author/${segment(slug)}`

export const blogSearchHref = (query: string) => `${BLOG_SEARCH}?q=${encodeURIComponent(query)}`

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function formatBlogDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return ''
  const month = MONTHS[Number(m[2]) - 1]
  return month ? `${month} ${m[3]}, ${m[1]}` : ''
}

export type BlogShareLinks = { x: string; linkedin: string }

export const blogShareLinks = (title: string, absoluteUrl: string): BlogShareLinks => ({
  x: `https://x.com/intent/post?text=${encodeURIComponent(title)}&url=${encodeURIComponent(absoluteUrl)}`,
  linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(absoluteUrl)}`
})

export type BlogBadgeTone = 'ruby' | 'violet' | 'orange'

type BlogCardBadgeTone = 'updates' | 'communities' | 'about'

const categoryTones: Record<string, { article: BlogBadgeTone; card: BlogCardBadgeTone }> = {
  announcements: { article: 'ruby', card: 'updates' },
  updates: { article: 'ruby', card: 'updates' },
  platform: { article: 'violet', card: 'about' },
  'about-decentraland': { article: 'ruby', card: 'about' },
  community: { article: 'orange', card: 'communities' },
  communities: { article: 'ruby', card: 'communities' },
  'community-highlights': { article: 'orange', card: 'communities' }
}

export const blogBadgeTone = (slug: string): BlogBadgeTone => categoryTones[slug]?.article ?? 'ruby'
export const blogCardBadgeTone = (slug: string): BlogCardBadgeTone =>
  categoryTones[slug]?.card ?? 'about'
