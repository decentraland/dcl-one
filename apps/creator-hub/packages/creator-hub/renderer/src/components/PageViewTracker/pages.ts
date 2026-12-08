import { matchPath } from 'react-router';

// The app's routes (`renderer/src/index.tsx`), most specific first; `pages.spec.ts` checks that
// the two lists match.
export const PAGES = [
  '/analytics/:placeId',
  '/manage/land/:id/:tab?',
  '/manage/world/:name/:tab?',
  '/learn/videos',
  '/learn/docs',
  '/home',
  '/scenes',
  '/templates',
  '/collections',
  '/analytics',
  '/manage',
  '/earn',
  '/learn',
  '/more',
  '/editor',
  '/sign-in',
  '/',
];

const SAME_PAGE: Record<string, string> = { '/': '/home' };

export function pageOf(pathname: string): { page: string; tab: string | null } | null {
  for (const pattern of PAGES) {
    const match = matchPath(pattern, pathname);
    if (match) {
      const page = pattern.replace(/\/:tab\?$/, '');
      return { page: SAME_PAGE[page] ?? page, tab: match.params.tab ?? null };
    }
  }
  return null;
}
