import { Navigate, useParams } from 'react-router';

/** Replaces the current route with one built from its parameters, each kept URL-encoded. */
export function RedirectParams({ to }: { to: (params: Record<string, string>) => string }) {
  const params = useParams();
  const encoded = Object.fromEntries(
    Object.entries(params).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, encodeURIComponent(value)]],
    ),
  );
  return (
    <Navigate
      to={to(encoded)}
      replace
    />
  );
}
