import { useEffect, useRef, useState, type RefObject } from "react";

export function useLoadMore(
  hasMore: boolean,
  busy: boolean,
  loadMore: () => void,
  root?: RefObject<HTMLElement | null>,
) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(loadMore);
  // Decided after hydration, so the server and the first browser render agree.
  const [manual, setManual] = useState(false);
  useEffect(() => {
    latest.current = loadMore;
  });
  useEffect(() => setManual(typeof IntersectionObserver === "undefined"), []);
  useEffect(() => {
    const node = ref.current;
    if (!node || !hasMore || busy || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current();
      },
      { root: root?.current ?? null, rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, busy, root]);
  return { ref, manual };
}
