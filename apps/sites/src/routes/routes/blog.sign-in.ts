import { replace } from "react-router";

import { sitePath } from "@/core/lib/router/site-path";
import { loginPath } from "@/features/auth/login/redirect";

// Older links can name an article relative to the Blog or already include /blog.
function blogReturnPath(url: URL): string {
  const path = sitePath(url.searchParams.get("redirectTo"), url.origin);
  if (!path) return "/blog";
  const target = new URL(path, url.origin);
  if (!/^\/blog(?:\/|$)/i.test(target.pathname)) target.pathname = `/blog${target.pathname}`;
  // Sending the user back to this alias would start sign-in again.
  try {
    if (/^\/blog\/sign-in\/*$/i.test(decodeURIComponent(target.pathname))) return "/blog";
  } catch {
    return "/blog";
  }
  return target.pathname + target.search + target.hash;
}

export function loader({ request }: { request: Request }) {
  return replace(loginPath(blogReturnPath(new URL(request.url))), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
