import { Navigate, useLocation, useParams } from 'react-router';

/**
 * Replaces the current route with one built from its parameters, each kept URL-encoded, keeping
 * the query string and the hash.
 */
export function RedirectParams({ to }: { to: (params: Record<string, string>) => string }) {
  const params = useParams();
  const { search, hash } = useLocation();
  const encoded = Object.fromEntries(
    Object.entries(params).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, encodeURIComponent(value)]],
    ),
  );
  return (
    <Navigate
      to={`${to(encoded)}${search}${hash}`}
      replace
    />
  );
}
